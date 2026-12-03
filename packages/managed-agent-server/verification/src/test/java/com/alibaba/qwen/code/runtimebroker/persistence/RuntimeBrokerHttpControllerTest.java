package com.alibaba.qwen.code.runtimebroker.persistence;

import com.alibaba.fastjson2.JSON;
import com.alibaba.qwen.code.runtimebroker.DelegatingBindingRepository;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationGrant;
import com.alibaba.qwen.code.runtimebroker.RuntimePublicationVerifier;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.http.RuntimeBrokerHttpControllerTestFixture;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;
import com.alibaba.qwen.code.runtimebroker.provisioning.staticruntime.StaticRuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.security.ProtectedSecret;
import com.alibaba.qwen.code.runtimebroker.service.RuntimeBrokerService;
import org.junit.jupiter.api.Test;

import javax.sql.DataSource;
import java.lang.reflect.Proxy;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

// 【補足】このファイルの役割: Runtime Broker の HTTP API（RuntimeBrokerHttpController）を、実際に HTTP サーバーを
// 立てて（RuntimeBrokerHttpControllerTestFixture）クライアントから叩いて検証する結合寄りのテスト。
// Runtime Broker は、エージェント本体（Harness）からのツール実行要求を受け、実行環境（Runtime / ワーカー）を確保して
// ツールを実行させ、その状態を DB（ここでは H2）に永続化する仲介役。主な API:
//   - /tool-sessions:acquire, :release … Runtime セッションの取得・解放
//   - /executions:prepare → /executions/{id}:start → GET /executions/{id} … ツール実行の「予約→開始→状態取得」
//   - /executions/{id}:cancel, :acknowledge … キャンセル・結果の受領確認
//   - /tool-sessions/{id}/control … ワーカーへの制御操作（manifest 取得、ファイル履歴など）
// 検証の主眼:
//   - 冪等性（idempotency）: 同じ要求を再送しても、ワーカーへの実行送信（dispatch）は 1 回だけ
//   - 応答喪失時の扱い: ワーカーが実行したか不明なら UNKNOWN とし、勝手に再実行せずワーカーに状態を問い合わせる
//   - 入力検証: 余分なフィールド・不正な値は、DB 書き込みやワーカー呼び出しより前に 400 で拒否する
//   - 障害時: DB 障害は再試行可能な 503、それ以外の内部エラーは 500 にマップする
// ワーカーは FailingTransport（呼び出し回数を数える偽物）で置き換え、各テストは「何回呼ばれたか」で副作用の有無を確認する。
// static な verifyExternalFileHistoryAcrossBrokerReplicas() は JdbcRuntimeBrokerMySqlIT から MySQL でも実行される。
public class RuntimeBrokerHttpControllerTest {
    // 【補足】/runtimes:capabilities（実行環境の能力情報の読み取り）は、受付用リゾルバ（resolveAdmission）だけを使い、
    // binding の作成やワーカーの acquire・実行を一切起こさないことを確認する。
    // runtimeSessionId のような不要なフィールドは 400、受付が閉じていれば 409 を返す。
    @Test
    void capabilityReadsResolveAdmissionWithoutAllocatingOrAcquiringARuntime() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, "workspace");
        var admissions = new AtomicInteger();
        HarnessSessionResolver resolver = new HarnessSessionResolver() {
            @Override public CompletionStage<RuntimeScope> resolve(String id) {
                throw new AssertionError("Capabilities must use the admission resolver");
            }

            @Override public CompletionStage<RuntimeScope> resolveAdmission(String id) {
                return admissions.incrementAndGet() == 1 ? CompletableFuture.completedFuture(scope)
                        : CompletableFuture.failedFuture(new RuntimeBrokerException(
                                409, "runtime_admission_closed", "Session is closed", false));
            }
        };
        try (Fixture fixture = new Fixture(false, resolver, scope)) {
            var body = new HashMap<String, Object>(Map.of(
                    "protocolVersion", 1, "requestId", "capabilities", "harnessSessionId", "harness"));
            var response = fixture.post("/runtimes:capabilities", body);
            assertEquals(200, response.statusCode(), response.body());
            var actual = JSON.parseObject(response.body());
            assertEquals(Set.of("protocolVersion", "harnessSessionId", "scope"), actual.keySet());
            assertEquals(WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST,
                    actual.getJSONObject("scope").getString("capabilityDigest"));
            assertEquals("workspace", actual.getJSONObject("scope").getString("isolationClass"));
            assertNull(fixture.bindings.findActive(new RuntimeProvisionRequest(scope, null, "static")));
            assertEquals(0, fixture.transport.acquisitions.get());
            assertEquals(0, fixture.transport.executions.get());
            body.put("runtimeSessionId", "untrusted");
            assertEquals(400, fixture.post("/runtimes:capabilities", body).statusCode());
            assertEquals(1, admissions.get());
            body.remove("runtimeSessionId");
            assertEquals(409, fixture.post("/runtimes:capabilities", body).statusCode());
            assertEquals(2, admissions.get());
            assertNull(fixture.bindings.findActive(new RuntimeProvisionRequest(scope, null, "static")));
        }
    }

    // 【補足】MCP サーバー定義の一覧取得（mcp-definitions）が、既存の binding を読むだけでワーカーの acquire をしないことを確認する。
    // runtimeSessionId 指定時はその所有者の binding を読み、存在しない所有者や drain 後は 409 で拒否する。
    @Test
    void mcpInventoryReadsTheSelectedBindingWithoutAcquiringOrReplacingAnOwner() throws Exception {
        // Session isolation is the scope whose Harness admission JDBC fences on
        // drain, so the inventory refusal after requestHarnessDrain is exercised.
        // ドレイン時に JDBC が Harness の受付をフェンスするのはセッション分離スコープである。そのため
        // requestHarnessDrain 後の一覧取得の拒否を検証できる。
        var sessionScope = new RuntimeScope("tenant", "workspace", "generation",
                "/workspace", "capability", "session");
        try (Fixture fixture = new Fixture(false, null, sessionScope)) {
            String path = "/harness-sessions/harness/mcp-definitions";
            var body = new HashMap<String, Object>(Map.of("protocolVersion", 1, "requestId", "inventory", "harnessSessionId", "harness"));
            var first = fixture.post(path, body);
            assertEquals(200, first.statusCode(), first.body());
            assertEquals(0, fixture.transport.acquisitions.get());
            assertEquals(0, fixture.transport.executions.get());
            assertEquals("docs", JSON.parseObject(first.body()).getJSONArray("servers").getJSONObject(0).getString("serverId"));
            assertEquals("no-store", first.headers().firstValue("Cache-Control").orElse(null));
            var owner = fixture.service.acquire("harness", "original-mcp", "bootstrap").toCompletableFuture().join();
            body.put("runtimeSessionId", "original-mcp");
            assertEquals(200, fixture.post(path, body).statusCode());
            assertEquals(owner.getBindingId(), fixture.transport.inventoryBinding.get());
            assertEquals(1, fixture.transport.acquisitions.get());
            body.put("runtimeSessionId", "missing-owner");
            assertEquals(409, fixture.post(path, body).statusCode());
            fixture.service.requestHarnessDrain("tenant", "harness");
            body.put("runtimeSessionId", "original-mcp");
            assertEquals(409, fixture.post(path, body).statusCode());
            assertEquals(1, fixture.transport.acquisitions.get());
        }
    }

    // 【補足】事前起動（warm）と acquire の応答に、元のスコープ情報（テナント・ワークスペース・世代・能力ダイジェスト・
    // 分離クラス isolationClass）がそのまま返ることを、session 分離と workspace 分離の両方で確認する。
    @Test
    void warmAndAcquireExposeTheOriginalScopeIsolationClass() throws Exception {
        for (String capability : List.of("capability", WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST)) {
            // The Workspace arm's admission pins a numeric Workspace generation,
            // so the scope carries one; the isolation class under test is unchanged.
            // Workspace 側の受付では数値の Workspace 世代を固定するため、スコープにその値を含める。
            // 検証対象の分離クラスは変更しない。
            var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace", capability,
                    WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST.equals(capability) ? "workspace" : "session");
            try (Fixture fixture = new Fixture(false, null, scope)) {
                HttpResponse<String> warmed = fixture.post("/runtimes:warm", Map.of(
                        "protocolVersion", 1, "requestId", "warm", "harnessSessionId", "harness"));
                HttpResponse<String> acquired = fixture.post("/tool-sessions:acquire", Map.of(
                        "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
                for (var response : List.of(warmed, acquired)) {
                    assertEquals(200, response.statusCode(), response.body());
                    var body = JSON.parseObject(response.body());
                    assertEquals("static", body.getJSONObject("runtime").getString("provisionerKind"));
                    var actual = body.getJSONObject("scope");
                    assertEquals(scope.getTenantId(), actual.getString("tenantId"));
                    assertEquals(scope.getWorkspaceId(), actual.getString("workspaceId"));
                    assertEquals(scope.getWorkspaceGeneration(), actual.getString("workspaceGeneration"));
                    assertEquals(capability, actual.getString("capabilityDigest"));
                    assertEquals(scope.getIsolationClass(), actual.getString("isolationClass"), response.body());
                }
            }
        }
    }

    // 【補足】H2 で verifyExternalFileHistoryAcrossBrokerReplicas() を実行する入口（MySQL 版は JdbcRuntimeBrokerMySqlIT）。
    @Test
    void externalFileHistoryReachesTheOriginalRuntimeAcrossBrokerReplicas() throws Exception {
        var source = new org.h2.jdbcx.JdbcDataSource();
        source.setURL("jdbc:h2:mem:broker-file-history-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        verifyExternalFileHistoryAcrossBrokerReplicas(source);
    }

    // 【補足】外部ワークスペース（EXTERNAL_WORKSPACE）型の runtime で、複数のブローカーレプリカ（original / binder / preparer）が
    // 同じ DB を共有する状況を作り、ファイル履歴の制御操作（bind / prepare）が元の runtime に届くことを確認する。
    //   - provisioner は永続化された seed からリースを復元する版の provision() だけを許し、配置（ensureResource）は 1 回だけ
    //   - 別ハーネスからの要求（foreign）は 404 でワーカーに届かない
    //   - 各レプリカは acquire をやり直さずに、元のリース（runtime インスタンス ID・リース ID・エポック）で制御を送る
    // 続けて verifyFileExecutionAcrossColdReplicas() でツール実行も同様に検証する。
    static void verifyExternalFileHistoryAcrossBrokerReplicas(DataSource source) throws Exception {
        ManagedSchema.initialize(source);
        var scope = new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace");
        var placements = new AtomicInteger();
        RuntimeProvisioner provisioner = new RuntimeProvisioner() {
            private final URI endpoint = URI.create("http://127.0.0.1:1234");

            @Override
            public String kind() {
                return RuntimeProviderKinds.EXTERNAL_WORKSPACE;
            }

            @Override
            public RuntimeProvisionRequest createRequest(RuntimeScope requested, String isolationKey) {
                return new RuntimeProvisionRequest(requested, isolationKey, kind(), requested.getWorkspaceId());
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
                throw new AssertionError("External Workspace must use its durable seed");
            }

            @Override
            public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
                return CompletableFuture.completedFuture(new RuntimeLease(seed.getProvisionalRuntimeId(),
                        endpoint, seed.getToken(), seed.getLeaseId(), seed.getEpoch()));
            }

            @Override
            public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
                placements.incrementAndGet();
                return CompletableFuture.completedFuture(new RuntimeResourceHandle(kind(), 1, Map.of("worker", "original")));
            }

            @Override
            public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
                return handle != null && kind().equals(handle.getKind());
            }

            @Override
            public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
                    RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
                return CompletableFuture.completedFuture(RuntimeObservation.ready(handle,
                        endpoint, seed.getProvisionalRuntimeId(), seed.getLeaseId(), seed.getEpoch()));
            }
        };
        try (Fixture original = new Fixture(source, scope, provisioner, "original");
                Fixture binder = new Fixture(source, scope, provisioner, "binder");
                Fixture preparer = new Fixture(source, scope, provisioner, "preparer")) {
            HttpResponse<String> acquired = original.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode(), acquired.body());
            var runtime = JSON.parseObject(acquired.body()).getJSONObject("runtime");
            RuntimeBindingRecord binding = original.bindings.findById(runtime.getString("bindingId"));
            assertEquals(RuntimeBindingRecord.State.READY, binding.getState());
            assertEquals(Long.toString(binding.getGeneration()), runtime.getString("generation"));
            assertTrue(WorkspaceExecutionProfile.isExternalWorkspaceRequest(binding.getRequest()));

            var bind = Map.of("kind", "raw-file-history", "action", "bind",
                    "state", Map.of("ownerSessionId", "harness", "snapshots", List.of(), "files", Map.of()));
            var prepare = Map.of("kind", "raw-file-history", "action", "prepare",
                    "promptId", "turn", "paths", List.of("marker.txt"));
            HttpResponse<String> foreign = binder.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "foreign", "harnessSessionId", "foreign",
                    "operation", prepare));
            assertEquals(404, foreign.statusCode(), foreign.body());
            assertEquals(0, binder.transport.controls.get());

            var operations = List.of(bind, prepare);
            var replicas = List.of(binder, preparer);
            for (int i = 0; i < operations.size(); i++) {
                var operation = operations.get(i);
                var replica = replicas.get(i);
                var action = (String) operation.get("action");
                replica.transport.controlResults.put("raw-file-history", CompletableFuture.completedFuture(Map.of("action", action)));
                HttpResponse<String> response = replica.post("/tool-sessions/runtime/control", Map.of(
                        "protocolVersion", 1, "requestId", action, "harnessSessionId", "harness", "operation", operation));
                assertEquals(200, response.statusCode(), response.body());
                assertEquals(action, JSON.parseObject(response.body()).getJSONObject("result").getString("action"));
                assertEquals(operation, replica.transport.lastControl);
                assertEquals(1, replica.transport.controls.get());
                assertEquals(0, replica.transport.acquisitions.get());
                assertEquals("runtime", replica.transport.lastControlSession.getRuntimeSessionId());
                assertEquals("harness", replica.transport.lastControlSession.getHarnessSessionId());
                assertEquals(scope, replica.transport.lastControlSession.getScope());
                assertEquals(binding.getLease().getRuntimeInstanceId(), replica.transport.lastControlLease.getRuntimeInstanceId());
                assertEquals(binding.getLease().getLeaseId(), replica.transport.lastControlLease.getLeaseId());
                assertEquals(binding.getLease().getEpoch(), replica.transport.lastControlLease.getEpoch());
            }
            assertEquals(1, placements.get());
            assertEquals(1, original.transport.acquisitions.get());
            assertEquals(0, original.transport.controls.get());

            verifyFileExecutionAcrossColdReplicas(source, scope, provisioner, binding);
            assertEquals(1, placements.get());
        }
    }

    // 【補足】起動直後（cold）の別々のレプリカで、予約（reserver）→ 状態取得（reader）→ 開始（starter）→ 解放（releaser）を
    // 分担しても正しく動くことを確認する。
    //   - 予約時点ではワーカーに送らない。開始は starter からの 1 回だけで、同じ開始要求を reserver が再送しても再実行しない
    //   - 完了後の読み取りで、元の binding ID と世代が返る
    //   - 解放時にワーカーの証明（attestation）が取れなければ 503 でセッションは READY のまま、取れれば RELEASED になる
    //   - 解放後の制御操作は 409 runtime_session_not_ready。どのレプリカも acquire を呼ばない
    private static void verifyFileExecutionAcrossColdReplicas(DataSource source, RuntimeScope scope,
            RuntimeProvisioner provisioner, RuntimeBindingRecord binding) throws Exception {
        String payload = "{\"toolName\":\"write_file\",\"input\":{\"file_path\":\"marker.txt\",\"content\":\"replica marker\"}}";
        String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(payload.getBytes(StandardCharsets.UTF_8)));
        try (Fixture reserver = new Fixture(source, scope, provisioner, "reserver");
                Fixture reader = new Fixture(source, scope, provisioner, "reader");
                Fixture starter = new Fixture(source, scope, provisioner, "starter");
                Fixture releaser = new Fixture(source, scope, provisioner, "releaser")) {
            var reserved = reserver.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "reserve", "idempotencyKey", "file-write",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String executionId = JSON.parseObject(reserved.body()).getString("executionCallId");
            assertEquals(0, reserver.transport.executions.get());

            String executionPath = "/executions/" + executionId;
            var read = HttpRequest.newBuilder(reader.uri(executionPath
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            var prepared = reader.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, prepared.statusCode(), prepared.body());
            assertEquals("prepared", JSON.parseObject(prepared.body()).getJSONObject("status").getString("state"));

            starter.transport.fail = false;
            Map<String, Object> startRequest = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "payloadJson", payload);
            var started = starter.post(executionPath + ":start", startRequest);
            assertEquals(200, started.statusCode(), started.body());
            assertEquals(1, starter.transport.executions.get());
            assertEquals("write_file", starter.transport.lastReference.get("toolName"));
            assertEquals(200, reserver.post(executionPath + ":start", startRequest).statusCode());
            assertEquals(0, reserver.transport.executions.get());

            var finished = reader.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, finished.statusCode(), finished.body());
            var receipt = JSON.parseObject(finished.body());
            assertEquals(binding.getBindingId(), receipt.getString("runtimeBindingId"));
            assertEquals(Long.toString(binding.getGeneration()), receipt.getString("bindingGeneration"));
            var status = receipt.getJSONObject("status");
            assertEquals("settled", status.getString("state"));
            assertEquals("success", status.getJSONObject("result").getString("executionStatus"));

            var sessions = new JdbcRuntimeSessionRepository(source);
            Map<String, Object> releaseRequest = Map.of(
                    "protocolVersion", 1, "requestId", "release", "harnessSessionId", "harness");
            releaser.transport.attestationFailure = new RuntimeBrokerException(503,
                    "managed_runtime_unavailable", "Worker attestation is unavailable", true);
            var unavailable = releaser.post("/tool-sessions/runtime:release", releaseRequest);
            assertEquals(503, unavailable.statusCode(), unavailable.body());
            assertEquals("managed_runtime_unavailable", JSON.parseObject(unavailable.body()).getString("code"));
            assertEquals(1, releaser.transport.attestations.get());
            assertEquals(0, releaser.transport.releases.get());
            assertEquals(RuntimeSessionRecord.State.READY, sessions.findHistorical("tenant", "harness", "runtime").getState());

            releaser.transport.attestationFailure = null;
            var released = releaser.post("/tool-sessions/runtime:release", releaseRequest);
            assertEquals(200, released.statusCode(), released.body());
            assertTrue(JSON.parseObject(released.body()).getBooleanValue("released"));
            assertEquals(2, releaser.transport.attestations.get());
            assertEquals(1, releaser.transport.releases.get());
            assertEquals(RuntimeSessionRecord.State.RELEASED, sessions.findHistorical("tenant", "harness", "runtime").getState());
            var closed = releaser.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "closed", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "raw-file-history", "action", "snapshot")));
            assertEquals(409, closed.statusCode(), closed.body());
            assertEquals("runtime_session_not_ready", JSON.parseObject(closed.body()).getString("code"));
            assertEquals(0, releaser.transport.controls.get());
            for (var replica : List.of(reserver, reader, starter, releaser)) {
                assertEquals(0, replica.transport.acquisitions.get());
            }
        }
    }

    // 【補足】復旧用の acquire（recoveryBindingId / recoveryGeneration 指定）が元の binding と provisioner 種別を返すこと、
    // binding ID や世代が一致しないセッションに対しては workspace_close_identity_unverified で拒否することを確認する。
    @Test
    void recoveryAcquireReportsTheOriginalBindingProvider() throws Exception {
        var scope = new RuntimeScope("tenant", "workspace", "generation", "/workspace", "capability", "session");
        try (Fixture fixture = new Fixture(false, null, scope)) {
            RuntimeSessionRecord owner = fixture.service.acquire("harness", "runtime", "bootstrap")
                    .toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "recover", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "turnKind", "bootstrap",
                    "recoveryBindingId", owner.getBindingId(),
                    "recoveryGeneration", Long.toString(owner.getRuntimeGeneration())));
            assertEquals(200, response.statusCode(), response.body());
            var runtime = JSON.parseObject(response.body()).getJSONObject("runtime");
            assertEquals(owner.getBindingId(), runtime.getString("bindingId"));
            assertEquals(Long.toString(owner.getRuntimeGeneration()), runtime.getString("generation"));
            assertEquals("static", runtime.getString("provisionerKind"));
            for (RuntimeSessionRecord foreign : List.of(
                    new RuntimeSessionRecord(owner.getSession(), "missing", owner.getRuntimeGeneration(),
                            owner.getState(), owner.getVersion(), owner.getLastActiveAt()),
                    new RuntimeSessionRecord(owner.getSession(), owner.getBindingId(), owner.getRuntimeGeneration() + 1,
                            owner.getState(), owner.getVersion(), owner.getLastActiveAt()))) {
                assertEquals("workspace_close_identity_unverified", assertThrows(RuntimeBrokerException.class,
                        () -> fixture.service.runtimeProvisionerKind(foreign)).getCode());
            }
        }
    }

    // 【補足】未対応の操作（:resolve）は 501 を返し、ワーカーへの実行送信もしないことを確認する。
    @Test
    void unsupportedOperationsNeverDispatchOrClaimResolution() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpResponse<String> acquired = fixture.post("/tool-sessions:acquire", Map.of(
                    "protocolVersion", 1, "requestId", "acquire",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "turnKind", "bootstrap"));
            assertEquals(200, acquired.statusCode());
            var body = JSON.parseObject(acquired.body());
            assertEquals("generation", body.getJSONObject("scope").getString("workspaceGeneration"));
            assertEquals("1", body.getJSONObject("runtime").getString("generation"));
            assertTrue(!body.getJSONObject("runtime").getString("bindingId").isEmpty());
            for (String path : new String[] {"/executions/call:resolve"}) {
                HttpResponse<String> response = fixture.post(path, Map.of(
                        "protocolVersion", 1, "requestId", "request",
                        "idempotencyKey", "key", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "turnId", "turn",
                        "toolCallId", "call", "requestDigest", "digest",
                        "reference", reference(), "resolution", "accepted_unknown"));
                assertEquals(501, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_operation_unsupported"));
            }
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】active-holds（保持中のバックグラウンドプロセス/モニターを持つ Runtime セッションの一覧）が、
    // 終了済みのもの（call-exited）を除いた runtime-a / runtime-b を返すこと、harnessSessionId 欠落は 400 になることを確認する。
    @Test
    void activeHoldsListsTheHarnessLiveHoldRuntimes() throws Exception {
        // #13930 R1-2: the reloaded Harness restores the close's drain
        // obligation through this read-only route.
        // #13930 R1-2。再読み込みした Harness は、この読み取り専用ルートからクローズ時のドレイン義務を
        // 復元する。
        try (Fixture fixture = new Fixture()) {
            RuntimeSessionRecord sessionA = fixture.service
                    .acquire("harness", "runtime-a", "bootstrap")
                    .toCompletableFuture().join();
            RuntimeSessionRecord sessionB = fixture.service
                    .acquire("harness", "runtime-b", "bootstrap")
                    .toCompletableFuture().join();
            admitHold(fixture, sessionA, "call-a", "background_v3_process");
            admitHold(fixture, sessionB, "call-b", "background_v3_monitor");
            fixture.executions.settlePrepared(
                    admitHold(fixture, sessionA, "call-exited",
                            "background_v3_process"),
                    Map.of("state", "exited", "executionStatus", "success"),
                    java.time.Instant.now());

            HttpResponse<String> response = fixture.post(
                    "/tool-sessions:active-holds", Map.of("protocolVersion", 1,
                            "requestId", "holds", "harnessSessionId", "harness"));
            assertEquals(200, response.statusCode(), response.body());
            var body = JSON.parseObject(response.body());
            assertEquals(1, body.getIntValue("protocolVersion"));
            assertEquals("harness", body.getString("harnessSessionId"));
            assertEquals(Set.of("runtime-a", "runtime-b"),
                    Set.copyOf(body.getJSONArray("heldRuntimeSessionIds")
                            .toJavaList(String.class)));
            assertEquals(400, fixture.post("/tool-sessions:active-holds",
                    Map.of("protocolVersion", 1, "requestId", "bad"))
                    .statusCode());
        }
    }

    // 【補足】スコープ解決で予期しない例外が起きた場合も、汎用 500 ではなく対応付けられた 503 コードを返すことを確認する。
    @Test
    void activeHoldsMapsScopeResolutionFailures() throws Exception {
        // #13986 R1-8: every sibling resolver call answers the module's
        // mapped code; an unmapped throw here would escape as the generic
        // 500 runtime_broker_internal_error instead.
        // #13986 R1-8。他のすべてのリゾルバー呼び出しと同じく、モジュールが対応付けたコードを返す。
        // ここで未変換の例外が伝わると汎用の 500 runtime_broker_internal_error になってしまう。
        try (Fixture fixture = new Fixture(false,
                id -> {
                    throw new IllegalStateException("scope directory gone");
                })) {
            HttpResponse<String> response = fixture.post(
                    "/tool-sessions:active-holds", Map.of("protocolVersion", 1,
                            "requestId", "holds", "harnessSessionId", "harness"));
            assertEquals(503, response.statusCode(), response.body());
            assertTrue(
                    response.body().contains("runtime_hold_inventory_scope_failed"),
                    response.body());
        }
    }

    // 【補足】実行中のバックグラウンドプロセスがある状態で、通常の解放は 409 runtime_session_held（保持中）、
    // drain=true 付きの解放はプロセスを終了させて解放（200, released=true）になることを確認する。
    // controlResults で shell-status（実行中）/ shell-terminate（終了）の応答を仕込んでいる。
    @Test
    void releaseDecodesTheDrainFlagFromTheWire() throws Exception {
        // #13930 R1-19: the close's drain and the routine release differ
        // only by this body flag; a stringified or renamed key must not
        // degrade a drain into the routine arm that answers held.
        // #13930 R1-19。クローズ時のドレインと通常の解放を区別するのは本文のこのフラグだけである。
        // 値の文字列化やキー名の変更で、ドレインが保持中を返す通常解放に切り替わってはならない。
        try (Fixture fixture = new Fixture()) {
            RuntimeSessionRecord session = fixture.service
                    .acquire("harness", "runtime-drain", "bootstrap")
                    .toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            ToolExecutionRecord invocation = fixture.executions.findOrCreate(
                    ToolExecutionRecord.prepared(
                            "call-drain", "call-drain-key",
                            session.getBindingId(),
                            session.getRuntimeGeneration(), "harness",
                            "runtime-drain", "prompt", "call-drain", digest,
                            Map.of("sessionId", "runtime-drain", "promptId",
                                    "prompt", "callId", "call-drain",
                                    "argsDigest", digest)));
            fixture.executions.settlePrepared(invocation,
                    Map.of("state", "exited", "executionStatus", "success"),
                    Instant.now());
            Map<String, Object> processReference = new java.util.LinkedHashMap<>();
            processReference.put("dispatchMode", "background_v3_process");
            processReference.put("processOf", "call-drain");
            processReference.put("sessionId", "runtime-drain");
            processReference.put("promptId", "prompt");
            processReference.put("callId", "call-drain");
            processReference.put("argsDigest", digest);
            fixture.executions.findOrCreate(ToolExecutionRecord.prepared(
                    "call-drain:process", "call-drain:process",
                    session.getBindingId(), session.getRuntimeGeneration(),
                    "harness", "runtime-drain", "prompt", "call-drain",
                    digest, processReference));

            fixture.transport.controlResults.put("shell-status",
                    CompletableFuture.completedFuture(
                            Map.of("operationId", "call-drain",
                                    "state", "running")));
            fixture.transport.controlResults.put("shell-terminate",
                    CompletableFuture.completedFuture(
                            Map.of("operationId", "call-drain",
                                    "state", "exited",
                                    "evidence", Map.of("exitCode", 0))));
            HttpResponse<String> routine = fixture.post(
                    "/tool-sessions/runtime-drain:release", Map.of(
                            "protocolVersion", 1, "requestId", "routine",
                            "harnessSessionId", "harness"));
            assertEquals(409, routine.statusCode(), routine.body());
            assertTrue(routine.body().contains("runtime_session_held"),
                    routine.body());

            HttpResponse<String> drained = fixture.post(
                    "/tool-sessions/runtime-drain:release", Map.of(
                            "protocolVersion", 1, "requestId", "drained",
                            "harnessSessionId", "harness", "drain", true));
            assertEquals(200, drained.statusCode(), drained.body());
            assertTrue(drained.body().contains("\"released\":true"),
                    drained.body());
        }
    }

    // 【補足】バックグラウンドプロセス（dispatchMode 指定）の実行レコード "<callId>:process" を PREPARED で登録するヘルパー。
    private static ToolExecutionRecord admitHold(Fixture fixture,
            RuntimeSessionRecord session, String callId, String dispatchMode) {
        return fixture.executions.findOrCreate(ToolExecutionRecord.prepared(
                callId + ":process", callId + ":process", session.getBindingId(),
                session.getRuntimeGeneration(),
                session.getSession().getHarnessSessionId(),
                session.getRuntimeSessionId(), "turn", callId, "digest",
                Map.of("dispatchMode", dispatchMode, "sessionId",
                        session.getRuntimeSessionId(), "promptId", "turn",
                        "callId", callId, "argsDigest", "digest")));
    }

    // 【補足】provider 形式の参照での流れを確認する:
    //   - 戻り値のない制御（begin-turn）は "result":null をそのまま返す
    //   - prepare は永続予約だけでワーカーに送らない。予約済みのキーで即時実行 API（/executions）を使うと 400
    //   - provider 形式に payloadJson を混ぜた開始は 409、正しい開始でもワーカーが失敗（FailingTransport）すれば UNKNOWN 扱いの 409
    @Test
    void providerPreparationIsDurableAndVoidControlsKeepTheirNullResult() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> identity = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "call", "capabilityDigest", "a".repeat(64), "policyRevision", "policy");
            Map<String, Object> reference = new java.util.LinkedHashMap<>(identity);
            reference.put("invocationId", "invocation");
            reference.put("argsDigest", "b".repeat(64));
            HttpResponse<String> control = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                    "protocolVersion", 1, "requestId", "begin", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "begin-turn", "identity", identity)));
            assertEquals(200, control.statusCode(), control.body());
            assertTrue(control.body().contains("\"result\":null"), control.body());
            assertEquals(1, fixture.transport.controls.get());
            Map<String, Object> body = Map.of("protocolVersion", 1, "requestId", "prepare",
                    "idempotencyKey", "key", "harnessSessionId", "harness", "runtimeSessionId", runtime,
                    "turnId", "turn", "toolCallId", "call", "requestDigest", "b".repeat(64),
                    "reference", reference);
            HttpResponse<String> prepared = fixture.post("/executions:prepare", body);
            assertEquals(200, prepared.statusCode(), prepared.body());
            String executionId = JSON.parseObject(prepared.body()).getString("executionCallId");
            assertTrue(prepared.body().contains("\"state\":\"prepared\""));
            assertEquals(0, fixture.transport.executions.get());
            assertEquals(400, fixture.post("/executions", body).statusCode());
            HttpResponse<String> mixed = fixture.post("/executions/" + executionId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "mixed", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime, "payloadJson", "{\"toolName\":\"write_file\",\"input\":{}}"));
            assertEquals(409, mixed.statusCode(), mixed.body());
            assertTrue(mixed.body().contains("runtime_execution_conflict"));
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> started = fixture.post("/executions/" + executionId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(409, started.statusCode(), started.body());
            assertTrue(started.body().contains("runtime_broker_execution_unknown"));
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】結果を返す制御（manifest）では、ワーカーの戻り値が応答の result にそのまま入ることを確認する。
    @Test
    void resultBearingControlsCarryTheTransportResult() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            HttpResponse<String> control = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                    "protocolVersion", 1, "requestId", "manifest", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "manifest")));
            assertEquals(200, control.statusCode(), control.body());
            assertEquals(FailingTransport.MANIFEST, JSON.parseObject(control.body()).getJSONObject("result"));
            assertEquals(1, fixture.transport.controls.get());
        }
    }

    // 【補足】v2 の実行が UNKNOWN（ワーカー呼び出しが接続断で失敗）のとき、通常の GET ではワーカーに問い合わせず 409 を返し、
    // reconcile=true を明示したときだけワーカーに状態を聞いて確定（SETTLED）することを確認する。
    // reconcile=false は問い合わせなし、不正値は 400、別ハーネスからの reconcile は 409 で問い合わせなし。
    @Test
    void v2UnknownExecutionReconcilesOnlyWhenExplicitlyRequested() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap")
                    .toCompletableFuture().join();
            ToolExecutionRecord created = fixture.service.createExecution(
                    "harness", "runtime", "key", reference())
                    .toCompletableFuture().join();
            String path = "/executions/" + created.getExecutionCallId()
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest request = HttpRequest.newBuilder(fixture.uri(path))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(request,
                    HttpResponse.BodyHandlers.ofString());
            assertEquals(409, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_execution_unknown"));
            assertEquals(0, fixture.transport.statusRequests.get());
            assertEquals(1, fixture.transport.executions.get());
            fixture.transport.runtimeStatus = Map.of("state", "settled", "result",
                    Map.of("executionStatus", "success", "responseParts", java.util.List.of()));
            HttpResponse<String> passive = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, passive.statusCode(), passive.body());
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest disabled = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=false"))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(disabled, HttpResponse.BodyHandlers.ofString()).statusCode());
            HttpRequest invalid = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=invalid"))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(400, fixture.client.send(invalid, HttpResponse.BodyHandlers.ofString()).statusCode());
            HttpRequest foreign = HttpRequest.newBuilder(fixture.uri(
                    path.replace("harnessSessionId=harness", "harnessSessionId=other") + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> denied = fixture.client.send(foreign, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, denied.statusCode(), denied.body());
            assertTrue(denied.body().contains("runtime_execution_conflict"));
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest reconcile = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> late = fixture.client.send(reconcile, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, late.statusCode(), late.body());
            assertEquals("settled", JSON.parseObject(late.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.service.getExecution("harness", "runtime", created.getExecutionCallId())
                            .toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.executions.get());
            assertEquals(1, fixture.transport.statusRequests.get());
        }
    }

    // 【補足】ワーカーが落ちているとき、受動的な GET は問い合わせず 409、reconcile=true では 1 回だけ問い合わせて 503 を返し、
    // 実行状態は UNKNOWN のまま（勝手に失敗扱いにしない）であることを確認する。
    @Test
    void v2PassiveStatusDoesNotContactAnUnavailableWorker() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord created = fixture.service.createExecution("harness", "runtime", "key", reference())
                    .toCompletableFuture().join();
            fixture.transport.statusUnavailable = true;
            String path = "/executions/" + created.getExecutionCallId()
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest passive = HttpRequest.newBuilder(fixture.uri(path))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(passive, HttpResponse.BodyHandlers.ofString());
            assertEquals(409, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_execution_unknown"));
            assertEquals(0, fixture.transport.statusRequests.get());
            HttpRequest reconcile = HttpRequest.newBuilder(fixture.uri(path + "&reconcile=true"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> unavailable = fixture.client.send(reconcile, HttpResponse.BodyHandlers.ofString());
            assertEquals(503, unavailable.statusCode(), unavailable.body());
            assertTrue(unavailable.body().contains("managed_runtime_unavailable"));
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", created.getExecutionCallId())
                            .toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.statusRequests.get());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】protocolVersion は厳密に 1 でなければならない。浮動小数点の丸めで 1 になってしまう表記
    // （1.0000000000000001 など）や Java 風の接尾辞付き数値は 409 で拒否し、"1.0" は受け付けることを確認する。
    @Test
    void refusesAProtocolVersionThatIsNotExactlyOne() throws Exception {
        try (Fixture fixture = new Fixture()) {
            // Each literal would read as version 1.
            // どのリテラルもバージョン 1 として読まれる。
            for (String version : List.of("1.0000000000000001",
                    "0.10000000000000001E+1", "1.0000000000000001D", "65537S")) {
                HttpResponse<String> response = fixture.post(
                        "/tool-sessions:acquire", acquire(version));
                assertEquals(409, response.statusCode(), version);
                assertTrue(response.body().contains(
                        "runtime_broker_protocol_conflict"), version);
            }
            assertEquals(200, fixture.post("/tool-sessions:acquire",
                    acquire("1.0")).statusCode());
        }
    }

    // 【補足】protocolVersion を生の JSON 文字列として埋め込んだ acquire 要求本文を作る（数値表記をそのまま送るため）。
    private static String acquire(String protocolVersion) {
        return "{\"protocolVersion\":" + protocolVersion
                + ",\"requestId\":\"acquire\",\"harnessSessionId\":\"harness\","
                + "\"runtimeSessionId\":\"runtime\",\"turnKind\":\"bootstrap\"}";
    }

    // 【補足】Authorization ヘッダーが無い要求は、本文の処理より前に 401 で拒否されることを確認する。
    @Test
    void authenticatesBeforeProcessingUnsupportedOperations() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions:prepare"))
                    .POST(HttpRequest.BodyPublishers.ofString("{}"))
                    .build();
            assertEquals(401, fixture.client.send(request,
                    HttpResponse.BodyHandlers.ofString()).statusCode());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】multipart/form-data で送っても、認証（不正トークンは 401）や JSON 本文の読み取り（正しいトークンでも 400）を
    // 迂回できないことを確認する（Spring の multipart 処理経由の抜け道対策）。
    @Test
    void multipartCannotBypassAuthenticationOrTheBoundedBodyReader() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String body = "--broker\r\n"
                    + "Content-Disposition: form-data; name=\"payload\"\r\n\r\n"
                    + "{}\r\n--broker--\r\n";
            for (String token : new String[] {"wrong", "secret"}) {
                HttpRequest request = HttpRequest.newBuilder(
                        fixture.uri("/tool-sessions:acquire"))
                        .header("Authorization", "Bearer " + token)
                        .header("Content-Type",
                                "multipart/form-data; boundary=broker")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build();
                HttpResponse<String> response = fixture.client.send(request,
                        HttpResponse.BodyHandlers.ofString());
                assertEquals("wrong".equals(token) ? 401 : 400,
                        response.statusCode(), response.body());
                assertTrue(response.body().contains("wrong".equals(token)
                        ? "runtime_broker_unauthorized"
                        : "runtime_broker_invalid_json"), response.body());
            }
        }
    }

    // 【補足】予約（prepare）はワーカーに何も送らず、参照（reference）にツール入力本文を保存しないこと、
    // 開始（start）は予約時のダイジェストと一致する元のバイト列で、何度再送してもワーカー実行は 1 回だけになることを確認する。
    // 即時実行 API での迂回は 409、payload なしは 400、payload を 1 バイトでも変えた再送（末尾に空白）は 409。
    @Test
    void prepareHasNoEffectAndStartUsesOriginalBytesExactlyOnce() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"content\":\"你好\",\"number\":1.0}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", digest);
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            assertEquals(0, fixture.transport.executions.get());
            assertTrue(reserved.body().contains("prepared"));
            ToolExecutionRecord record = fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join();
            assertEquals(5, record.getReference().size());
            assertTrue(!record.getReference().containsKey("input"));
            // The immediate API cannot bypass the durable reservation.
            // 即時実行 API でも永続予約は必須である。
            assertEquals(409, fixture.post("/executions", Map.of(
                    "protocolVersion", 1, "requestId", "bypass", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference)).statusCode());
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> noPayload = fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "mixed", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime"));
            assertEquals(400, noPayload.statusCode(), noPayload.body());
            assertTrue(noPayload.body().contains("runtime_payload_invalid"));
            assertEquals(0, fixture.transport.executions.get());
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "payloadJson", payload);
            for (int attempt = 0; attempt < 2; attempt++) {
                HttpResponse<String> response = fixture.post("/executions/" + id + ":start", start);
                assertEquals(200, response.statusCode(), response.body());
                assertTrue(response.body().contains("settled"));
            }
            assertEquals(1, fixture.transport.executions.get());
            assertEquals("write_file", fixture.transport.lastReference.get("toolName"));
            assertEquals(409, fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "changed", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload + " ")).statusCode());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】v3 プロトコルの予約では、要求全体の正確なダイジェスト（requestDigest）と、正規化した入力のダイジェスト
    // （argsDigest）を別々に保持し、dispatchMode=deferred_v3 になることを確認する。
    // 公開許可（publication grant）の検証器がない Fixture なので開始は 503 で送信されず、キャンセルは not_started で確定する。
    @Test
    void v3ReservationKeepsCanonicalInputAndExactPayloadDigestsSeparate() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
            String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", canonical);
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                    Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", reference)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            ToolExecutionRecord record = fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join();
            assertEquals(exact, record.getRequestDigest());
            assertEquals(canonical, record.getReference().get("argsDigest"));
            assertEquals("deferred_v3", record.getReference().get("dispatchMode"));
            assertEquals(0, fixture.transport.executions.get());
            assertEquals(503, fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start-v3", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload)).statusCode());
            assertEquals(0, fixture.transport.executions.get());
            HttpResponse<String> cancelled = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel-v3", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime"));
            assertEquals(200, cancelled.statusCode(), cancelled.body());
            var result = JSON.parseObject(cancelled.body()).getJSONObject("status").getJSONObject("result");
            assertEquals("not_started", result.getString("executionStatus"));
            assertTrue(result.getJSONArray("responseParts").isEmpty());
            assertTrue(result.containsKey("capture") && result.get("capture") == null);
        }
    }

    // 【補足】v3 の予約で、参照側の runtimeProtocol=3/inputDigest（ローカル公開形式）と、
    // toolProtocol=v3/publicationId（リモート公開形式）を混在させると 400 で拒否することを確認する。
    @Test
    void v3ReservationRejectsMixedLocalAndRemotePublicationModes() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64),
                    "runtimeProtocol", 3, "inputDigest", "b".repeat(64));
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "mixed-v3"),
                    Map.entry("idempotencyKey", "mixed-v3"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", "sha256:" + "a".repeat(64)),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", reference)));
            assertEquals(400, response.statusCode(), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】廃止済みの CSI インライン入力フィールド（inputBytesBase64 / toolDefinitionBytesBase64）は、
    // どの組み合わせでも 400 runtime_broker_csi_removed で拒否することを確認する。
    @Test
    void prepareRejectsRetiredPrivateCsiInlineFields() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn",
                    "callId", "call", "argsDigest", "sha256:" + "a".repeat(64));
            for (Map<String, Object> extra : List.<Map<String, Object>>of(
                    Map.of("inputBytesBase64", "e30=", "toolDefinitionBytesBase64", "e30="),
                    Map.of("inputBytesBase64", "e30="),
                    Map.of("toolDefinitionBytesBase64", "e30="),
                    Map.of("toolProtocol", "v3", "publicationId", "pub-1",
                            "inputBytesBase64", "e30="))) {
                Map<String, Object> body = new java.util.LinkedHashMap<>(Map.ofEntries(
                        Map.entry("protocolVersion", 1), Map.entry("requestId", "csi-prepare"),
                        Map.entry("idempotencyKey", "csi-prepare"), Map.entry("harnessSessionId", "harness"),
                        Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                        Map.entry("toolCallId", "call"), Map.entry("requestDigest", "sha256:" + "a".repeat(64)),
                        Map.entry("reference", reference)));
                body.putAll(extra);
                HttpResponse<String> response = fixture.post("/executions:prepare", body);
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_csi_removed"), response.body());
            }
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】廃止済みの一括読み取り API（read-batch）は 501 を返し続けることを確認する。
    @Test
    void readBatchStaysRetiredAsNotImplemented() throws Exception {
        try (Fixture fixture = new Fixture()) {
            HttpResponse<String> response = fixture.post("/executions:read-batch",
                    Map.of("protocolVersion", 1, "harnessSessionId", "harness"));
            assertEquals(501, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_csi_removed"), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】v3 実行の開始で公開許可（grant）を 1 回だけワーカーに設定し、v3 実行を 1 回送ることを確認する。
    // 完了後の再送は再実行せず、トークンを変えた再送は 409。完了の検出は非同期なので最大 1 秒ポーリングで待つ。
    @Test
    void v3InstallsOneGrantAndReconcilesTheOriginalFinishedResult() throws Exception {
        try (Fixture fixture = new Fixture(true)) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
            String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                    Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                    Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                    Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                    Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                    Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                    Map.entry("reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", canonical))));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String id = JSON.parseObject(reserved.body()).getString("executionCallId");
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start-v3",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "payloadJson", payload, "publicationId", "pub-1", "publicationToken", "token");
            assertEquals(200, fixture.post("/executions/" + id + ":start", start).statusCode());
            for (int attempt = 0; attempt < 50 && !fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join().isSettled(); attempt++) {
                Thread.sleep(20);
            }
            assertTrue(fixture.service.getExecution("harness", "runtime", id)
                    .toCompletableFuture().join().isSettled());
            assertEquals(1, fixture.transport.installs.get());
            assertEquals(1, fixture.transport.v3Executions.get());
            assertEquals(200, fixture.post("/executions/" + id + ":start", start).statusCode());
            assertEquals(1, fixture.transport.v3Executions.get());
            Map<String, Object> changedGrant = new java.util.HashMap<>(start);
            changedGrant.put("publicationToken", "other-token");
            assertEquals(409, fixture.post("/executions/" + id + ":start", changedGrant).statusCode());
        }
    }

    // 【補足】v3 の送信または状態取得がリトライ不可（409）で拒否された場合、UNKNOWN で止まり、
    // 状態取得を繰り返さないことを確認する（送信拒否時は状態取得 0 回、状態取得拒否時は 1 回だけ）。
    @Test
    void nonRetryableV3DispatchOrStatusStopsWithoutRepeatedPolling() throws Exception {
        for (boolean dispatchUnsupported : new boolean[] {true, false}) {
            try (Fixture fixture = new Fixture(true)) {
                fixture.transport.v3Unsupported = dispatchUnsupported;
                fixture.transport.v3StatusUnsupported = !dispatchUnsupported;
                fixture.transport.v3RefusalStatus = 409;
                fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
                String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hi\"}}";
                String exact = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                        .digest(payload.getBytes(StandardCharsets.UTF_8)));
                String canonical = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                        .digest("{\"command\":\"printf hi\"}".getBytes(StandardCharsets.UTF_8)));
                HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.ofEntries(
                        Map.entry("protocolVersion", 1), Map.entry("requestId", "prepare-v3"),
                        Map.entry("idempotencyKey", "v3-key"), Map.entry("harnessSessionId", "harness"),
                        Map.entry("runtimeSessionId", "runtime"), Map.entry("turnId", "turn"),
                        Map.entry("toolCallId", "call"), Map.entry("requestDigest", exact),
                        Map.entry("toolProtocol", "v3"), Map.entry("publicationId", "pub-1"),
                        Map.entry("reference", Map.of("sessionId", "runtime", "promptId", "turn",
                                "callId", "call", "argsDigest", canonical))));
                assertEquals(200, reserved.statusCode(), reserved.body());
                String id = JSON.parseObject(reserved.body()).getString("executionCallId");
                HttpResponse<String> start = fixture.post("/executions/" + id + ":start", Map.of(
                        "protocolVersion", 1, "requestId", "start-v3", "harnessSessionId", "harness",
                        "runtimeSessionId", "runtime", "payloadJson", payload,
                        "publicationId", "pub-1", "publicationToken", "token"));
                assertEquals(409, start.statusCode(), start.body());
                assertTrue(start.body().contains("runtime_broker_execution_unknown"), start.body());
                ToolExecutionRecord execution = fixture.service.getExecution("harness", "runtime", id)
                        .toCompletableFuture().join();
                for (int attempt = 0; attempt < 50 && execution.getState() != ToolExecutionRecord.State.UNKNOWN;
                        attempt++) {
                    Thread.sleep(20);
                    execution = fixture.service.getExecution("harness", "runtime", id)
                            .toCompletableFuture().join();
                }
                assertEquals(ToolExecutionRecord.State.UNKNOWN, execution.getState());
                assertEquals(dispatchUnsupported ? 0 : 1, fixture.transport.v3StatusCalls.get());
            }
        }
    }

    // 【補足】即時実行 API に遅延実行用（dispatchMode=deferred）の参照を渡すと、送信前に 400 で拒否することを確認する。
    @Test
    void immediateExecutionRejectsDeferredReferencesBeforeDispatch() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            Map<String, Object> deferred = new java.util.HashMap<>(reference());
            deferred.put("dispatchMode", "deferred");
            HttpResponse<String> response = fixture.post("/executions", Map.of(
                    "protocolVersion", 1, "requestId", "bypass", "idempotencyKey", "fresh-key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "turnId", "turn", "toolCallId", "call", "requestDigest", "digest", "reference", deferred));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_reference_invalid"), response.body());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】ワーカーが実行を拒否し、まだ prepared のままの場合でも、呼び出し側への応答は 409 execution_unknown のままで、
    // キャンセルはワーカーに 1 回届くことを確認する（実行が始まっていないと断定しない、慎重側の扱い）。
    @Test
    void providerStartTheWorkerNeverBeganStaysUnknownForTheCaller() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        // プロバイダー参照には UUID 形式の Runtime セッション ID が含まれる。
        String runtime = "550e8400-e29b-41d4-a716-446655440303";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", runtime);
            // The worker refused the execute: it still holds the call as prepared.
            // ワーカーは実行を拒否したが、呼び出しは準備済みとして保持している。
            fixture.transport.runtimeStatus = Map.of("state", "prepared");
            for (int attempt = 0; attempt < 2; attempt++) {
                HttpResponse<String> started = fixture.post("/executions/" + id + ":start", start);
                assertEquals(409, started.statusCode(), started.body());
                assertEquals("runtime_broker_execution_unknown",
                        JSON.parseObject(started.body()).getString("code"));
            }
            // The cancel route shares the envelope: the call never started,
            // but the physical cancellation still reaches the worker.
            // キャンセルルートもエンベロープを共有する。呼び出しは一度も始まっていないが、実体に対する
            // キャンセルはワーカーに届く。
            HttpResponse<String> cancelled = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(409, cancelled.statusCode(), cancelled.body());
            assertEquals("runtime_broker_execution_unknown",
                    JSON.parseObject(cancelled.body()).getString("code"));
            assertEquals(1, fixture.transport.cancellations.get());
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(read, HttpResponse.BodyHandlers.ofString()).statusCode());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】ワーカーは実行したが応答が失われたケース。開始の再送では再実行せず、ワーカーの状態（executing）を返す。
    // その後ワーカーが結果を持てば、照会抑制期間（cooldown）後の GET で SETTLED に確定する。実行送信は 1 回だけ。
    @Test
    void providerObservesTheOriginalExecutionAfterResponseLoss() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        // プロバイダー参照には UUID 形式の Runtime セッション ID が含まれる。
        String runtime = "550e8400-e29b-41d4-a716-446655440302";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", runtime);
            // The worker ran the call, but its execute answer is lost.
            // ワーカーは呼び出しを実行したが、execute の応答は失われた。
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            HttpResponse<String> started = fixture.post("/executions/" + id + ":start", start);
            assertEquals(200, started.statusCode(), started.body());
            assertEquals("executing", JSON.parseObject(started.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            HttpResponse<String> repeated = fixture.post("/executions/" + id + ":start", start);
            assertEquals(200, repeated.statusCode(), repeated.body());
            assertEquals("executing", JSON.parseObject(repeated.body()).getJSONObject("status").getString("state"));
            // Its retained result settles the execution without a second dispatch.
            // ワーカーが保持する結果を使い、再ディスパッチせずに実行を確定する。
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success"));
            awaitObservationCooldown();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            assertEquals(ToolExecutionRecord.State.SETTLED,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】GET の結果は照会抑制期間中キャッシュされるが、:start（変更系の要求）への応答はキャッシュを使わず、
    // ワーカーの最新状態（settled）を返すことを確認する。
    @Test
    void startResponsesNeverServeTheCooldownCache() throws Exception {
        String runtime = "550e8400-e29b-41d4-a716-446655440305";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap")
                    .toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime,
                    "promptId", "turn", "callId", "worker-call",
                    "capabilityDigest", "a".repeat(64), "policyRevision",
                    "policy", "invocationId", "invocation", "argsDigest",
                    "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime,
                    "provider", reference).toCompletableFuture().join()
                    .getExecutionCallId();
            Map<String, Object> start = Map.of("protocolVersion", 1,
                    "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime);
            // The worker ran the call, but its execute answer is lost.
            // ワーカーは呼び出しを実行したが、execute の応答は失われた。
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            assertEquals(200, fixture.post("/executions/" + id + ":start",
                    start).statusCode());
            // A cooled GET stamps the "executing" answer.
            // 再照会の抑制を伴う GET が「executing」の応答を記録する。
            HttpRequest read = HttpRequest.newBuilder(fixture.uri(
                    "/executions/" + id
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId="
                            + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> executing = fixture.client.send(read,
                    HttpResponse.BodyHandlers.ofString());
            assertEquals(200, executing.statusCode(), executing.body());
            assertEquals("executing", JSON.parseObject(executing.body())
                    .getJSONObject("status").getString("state"));
            // The worker finishes inside the cooldown window; a :start
            // retry must answer from the Runtime, not the cache.
            // 照会抑制期間内にワーカーが終了する。:start の再試行にはキャッシュではなく Runtime
            // から応答する必要がある。
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "success"));
            HttpResponse<String> retried = fixture.post("/executions/" + id
                    + ":start", start);
            assertEquals(200, retried.statusCode(), retried.body());
            assertEquals("settled", JSON.parseObject(retried.body())
                    .getJSONObject("status").getString("state"),
                    "a mutation response must not serve the cooldown cache");
        }
    }

    // 【補足】応答喪失で UNKNOWN の実行をキャンセルすると、ワーカーにキャンセルが 1 回届き、cancel_requested を返す。
    // その後ワーカーが cancelled で確定すれば、GET で settled / cancelled になることを確認する。
    @Test
    void providerCancelsTheOriginalExecutionAfterResponseLoss() throws Exception {
        // Provider references carry a UUID Runtime Session id.
        // プロバイダー参照には UUID 形式の Runtime セッション ID が含まれる。
        String runtime = "550e8400-e29b-41d4-a716-446655440303";
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", runtime, "bootstrap").toCompletableFuture().join();
            Map<String, Object> reference = Map.of("sessionId", runtime, "promptId", "turn",
                    "callId", "worker-call", "capabilityDigest", "a".repeat(64),
                    "policyRevision", "policy", "invocationId", "invocation", "argsDigest", "b".repeat(64));
            String id = fixture.service.prepareExecution("harness", runtime, "provider", reference)
                    .toCompletableFuture().join().getExecutionCallId();
            // The worker started the call, but its execute answer is lost.
            // ワーカーは呼び出しを開始したが、execute の応答は失われた。
            fixture.service.startExecution("harness", runtime, id).toCompletableFuture().join();
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", runtime, id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "cancel_requested");
            HttpResponse<String> cancelling = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness",
                    "runtimeSessionId", runtime));
            assertEquals(200, cancelling.statusCode(), cancelling.body());
            assertEquals("cancel_requested",
                    JSON.parseObject(cancelling.body()).getJSONObject("status").getString("state"));
            // The cancellation reached the worker still running the call.
            // 呼び出しの実行中にキャンセルがワーカーに届いた。
            assertEquals(1, fixture.transport.cancellations.get());
            fixture.transport.runtimeStatus = Map.of("state", "settled",
                    "result", Map.of("executionStatus", "cancelled"));
            awaitObservationCooldown();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + id
                    + "?requestId=read&harnessSessionId=harness&runtimeSessionId=" + runtime))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            assertEquals("cancelled", fixture.service.getExecution("harness", runtime, id)
                    .toCompletableFuture().join().getExecutionStatus());
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】publisher 登録済みのセッションでの v3 実行（runtimeProtocol=3）の一連の状態遷移を確認する:
    // 予約 → 開始（応答喪失で UNKNOWN）→ GET で prepared / executing を観測 → キャンセル → settled → acknowledge。
    // 状態のキー集合（state, cancelRequested, lastSeq …）が常に同じ形であること、実行送信は 1 回だけであることも検証する。
    @Test
    void v3UsesSavedSelectionAndObservesTheOriginalExecutionAfterResponseLoss() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> registered = fixture.post("/tool-sessions/runtime:publisher", Map.of(
                    "protocolVersion", 1, "requestId", "register", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "publisher", Map.of("url", "http://127.0.0.1:1234/internal/hosted-shell-publisher/v1", // 【補足】ダミーの publisher URL（FailingTransport は実際には接続しない）
                            "token", "a".repeat(43))));
            assertEquals(200, registered.statusCode(), registered.body());
            assertEquals("1", JSON.parseObject(registered.body()).getString("bindingGeneration"));
            String payload = "{\"toolName\":\"run_shell_command\",\"input\":{\"command\":\"printf hello\"}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            Map<String, Object> reference = Map.of("sessionId", "runtime", "promptId", "turn", "callId", "worker-call",
                    "argsDigest", digest, "runtimeProtocol", 3, "inputDigest", "b".repeat(64));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "v3", reference)
                    .toCompletableFuture().join();
            assertThrows(RuntimeBrokerException.class,
                    () -> fixture.service.createExecution("harness", "runtime", "bypass", reference));
            String id = reserved.getExecutionCallId();
            fixture.service.startExecution("harness", "runtime", id, payload).toCompletableFuture().join();
            assertEquals(id, fixture.transport.lastReference.get("executionCallId"));
            ToolExecutionRecord unknown = fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join();
            assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
            assertTrue(!unknown.getReference().containsKey("executionCallId"));
            String route = "/executions/" + id + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime";
            HttpRequest request = HttpRequest.newBuilder(fixture.uri(route)).header("Authorization", "Bearer secret").GET().build();
            assertEquals(409, fixture.client.send(request, HttpResponse.BodyHandlers.ofString()).statusCode());
            fixture.transport.runtimeStatus = Map.of("state", "prepared");
            awaitObservationCooldown();
            HttpResponse<String> prepared = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, prepared.statusCode(), prepared.body());
            assertEquals("prepared", JSON.parseObject(prepared.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(prepared.body()).getJSONObject("status").keySet());
            HttpResponse<String> repeatedStart = fixture.post("/executions/" + id + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "repeat", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload));
            assertEquals(200, repeatedStart.statusCode(), repeatedStart.body());
            assertEquals("prepared", JSON.parseObject(repeatedStart.body()).getJSONObject("status").getString("state"));
            assertEquals(1, fixture.transport.executions.get());
            fixture.transport.runtimeStatus = Map.of("state", "executing");
            awaitObservationCooldown();
            HttpResponse<String> running = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, running.statusCode(), running.body());
            assertEquals("executing", JSON.parseObject(running.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(running.body()).getJSONObject("status").keySet());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "cancel_requested");
            // A mutation's response never serves the cooldown cache, so no
            // wait is needed before this cancel.
            // 変更要求への応答には照会抑制用のキャッシュを使わないため、このキャンセルの前に待つ必要は
            // ない。
            HttpResponse<String> cancelling = fixture.post("/executions/" + id + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(200, cancelling.statusCode(), cancelling.body());
            assertEquals("cancel_requested", JSON.parseObject(cancelling.body()).getJSONObject("status").getString("state"));
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap", "progress"),
                    JSON.parseObject(cancelling.body()).getJSONObject("status").keySet());
            assertTrue(JSON.parseObject(cancelling.body()).getJSONObject("status").getBooleanValue("cancelRequested"));
            assertEquals(1, fixture.transport.cancellations.get());
            assertEquals(ToolExecutionRecord.State.UNKNOWN,
                    fixture.service.getExecution("harness", "runtime", id).toCompletableFuture().join().getState());
            fixture.transport.runtimeStatus = Map.of("state", "settled", "result", Map.of("executionStatus", "cancelled"));
            awaitObservationCooldown();
            HttpResponse<String> settled = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            assertEquals("settled", JSON.parseObject(settled.body()).getJSONObject("status").getString("state"));
            HttpResponse<String> acknowledged = fixture.post("/executions/" + id + ":acknowledge", Map.of(
                    "protocolVersion", 1, "requestId", "ack", "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                    "receipt", Map.of("executionCallId", id)));
            assertEquals(200, acknowledged.statusCode(), acknowledged.body());
            assertTrue(JSON.parseObject(acknowledged.body()).getBooleanValue("acknowledged"));
            assertEquals(1, fixture.transport.executions.get());
        }
    }

    // 【補足】v3 の予約をワーカー送信前にキャンセルすると、not_started で確定し、capture は null で含まれることを確認する。
    @Test
    void v3PreparedCancellationNeverStartsAndCarriesNoCapture() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "v3-cancel",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "worker-call",
                            "argsDigest", "sha256:" + "a".repeat(64), "runtimeProtocol", 3, "inputDigest", "b".repeat(64)))
                    .toCompletableFuture().join();
            HttpResponse<String> cancelled = fixture.post("/executions/" + record.getExecutionCallId() + ":cancel", Map.of(
                    "protocolVersion", 1, "requestId", "cancel", "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(200, cancelled.statusCode(), cancelled.body());
            var result = JSON.parseObject(cancelled.body()).getJSONObject("status").getJSONObject("result");
            assertEquals("not_started", result.get("executionStatus"));
            assertTrue(result.containsKey("capture"), cancelled.body());
            assertEquals(null, result.get("capture"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】予約後にキャンセルしてから開始しても、ワーカーには送らずに確定済み（キャンセル）を返すことを確認する。
    @Test
    void cancelPreparedWorkNeverInvokesTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            fixture.service.cancelExecution("harness", "runtime", record.getExecutionCallId()).toCompletableFuture().join();
            assertTrue(fixture.service.startExecution("harness", "runtime", record.getExecutionCallId(), payload)
                    .toCompletableFuture().join().isSettled());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】予約要求に未知のフィールド（extra）があれば、予約を書き込む前に 400 で拒否し、DB に何も残らないことを確認する。
    @Test
    void rejectsExtraReserveFieldsBeforeWritingAReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", digest), "extra", true));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
            assertNull(fixture.executions.findByIdempotencyKey("key"));
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】参照（reference）にツール入力本文（input）を入れた予約は 400 で拒否し、何も書き込まないことを確認する。
    @Test
    void rejectsPayloadBearingReserveReferencesBeforeWritingAReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String digest = "sha256:" + "a".repeat(64);
            // The extra field rides inside the reference, so the request passes the
            // envelope shape and envelope/reference equality checks and is refused by
            // the service's own reference-shape check.
            // 追加フィールドを参照の内側に置くと、要求はエンベロープの構造とエンベロープ・参照間の一致の
            // 検査を通り、サービス自身の参照形式の検査で拒否される。
            Map<String, Object> reference = new HashMap<>(Map.of("sessionId", "runtime",
                    "promptId", "turn", "callId", "call", "argsDigest", digest));
            reference.put("input", Map.of());
            HttpResponse<String> response = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest, "reference", reference));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_reference_invalid"), response.body());
            assertNull(fixture.executions.findByIdempotencyKey("key"));
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】payloadJson が文字列でない（数値）開始要求は 400 で拒否し、予約レコードを一切変更しないことを確認する。
    @Test
    void rejectsANonStringStartPayloadBeforeTouchingTheReservation() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            Map<String, Object> body = new HashMap<>(Map.of("protocolVersion", 1, "requestId", "start",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            body.put("payloadJson", 123);
            HttpResponse<String> response = fixture.post(
                    "/executions/" + reserved.getExecutionCallId() + ":start", body);
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_payload_invalid"), response.body());
            assertUnchanged(reserved, fixture.executions.findByExecutionCallId(reserved.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.PREPARED, reserved.getState());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】開始要求に未知のフィールドがあれば 400 で拒否し、予約の状態やディスパッチ世代を変えないことを確認する。
    @Test
    void rejectsExtraStartFieldsBeforeChangingTheReservationOrDispatching() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.transport.fail = false;
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord reserved = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/executions/" + reserved.getExecutionCallId() + ":start",
                    Map.of("protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                            "runtimeSessionId", "runtime", "payloadJson", payload, "extra", true));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
            assertUnchanged(reserved, fixture.executions.findByExecutionCallId(reserved.getExecutionCallId()));
            assertEquals(ToolExecutionRecord.State.PREPARED, reserved.getState());
            assertEquals(0, reserved.getDispatchGeneration());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】制御操作に未知のフィールドがあれば 400 で拒否し、ワーカーへの制御呼び出しをしないことを確認する。
    @Test
    void rejectsUnknownControlFieldsBeforeCallingTheTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/tool-sessions/runtime/control", Map.of(
                    "protocolVersion", 1, "requestId", "control", "harnessSessionId", "harness",
                    "operation", Map.of("kind", "manifest", "extra", true)));
            assertEquals(400, response.statusCode(), response.body());
            assertTrue(response.body().contains("runtime_control_operation_invalid"), response.body());
            assertFalse(fixture.executions.hasActiveByRuntimeSession("runtime"));
            assertEquals(0, fixture.transport.controls.get());
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】履歴の bind 操作で、所有者（ownerSessionId / ownerRuntimeSessionId）が要求元と異なれば 400 で拒否する。
    // 他セッションの履歴を乗っ取れないようにするための検証。
    @Test
    void rejectsForeignHistoryOwnersBeforeCallingTheTransport() throws Exception {
        try (Fixture fixture = new Fixture()) {
            String harness = "550e8400-e29b-41d4-a716-446655440301";
            String runtime = "550e8400-e29b-41d4-a716-446655440302";
            fixture.service.acquire(harness, runtime, "bootstrap").toCompletableFuture().join();
            for (String owner : new String[] {"ownerSessionId", "ownerRuntimeSessionId"}) {
                Map<String, Object> binding = new java.util.LinkedHashMap<>(Map.of(
                        "ownerSessionId", harness, "ownerRuntimeSessionId", runtime,
                        "executionCwd", "/workspace", "snapshots", java.util.List.of()));
                binding.put(owner, "550e8400-e29b-41d4-a716-446655440303");
                HttpResponse<String> response = fixture.post("/tool-sessions/" + runtime + "/control", Map.of(
                        "protocolVersion", 1, "requestId", "control", "harnessSessionId", harness,
                        "operation", Map.of("kind", "bind-history", "binding", binding)));
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_control_operation_invalid"), response.body());
                assertFalse(fixture.executions.hasActiveByRuntimeSession(runtime));
                assertEquals(0, fixture.transport.controls.get());
                assertEquals(0, fixture.transport.executions.get());
            }
        }
    }

    // 【補足】DB（実行ストア）障害時の HTTP 応答を網羅的に確認するテスト。
    // ToolExecutionRepository を動的プロキシ（gate）で包み、指定メソッドだけ失敗させる。受付の書き込みは別 DataSource
    // （guardedSource）経由にして、接続取得を失敗させることで書き込み障害も再現する。確認内容:
    //   1. 読み取り障害で prepare は 503 runtime_broker_store_unavailable（retryable=true）、予約は残らない
    //   2. 障害が直れば同じ冪等性キーで再試行して登録できる
    //   3. GET / start（2 形式）/ cancel / acknowledge も同じ 503 にマップされる
    //   4. 書き込み障害（prepare の受付、キャンセル要求の書き込み）も 503 で、何も変更されない
    //   5. 障害ではない恒久的な不変条件違反（鍵リングの問題など）は 500・retryable=false で、内部情報を漏らさない
    //   6. 各ルートで横取りされた呼び出しが想定どおりであること、サービス close 後は 503 runtime_broker_closed
    @Test
    @SuppressWarnings("unchecked")
    public void answersAStoreFailureAsRetryableServiceUnavailable() throws Exception {
        var innerSource = new org.h2.jdbcx.JdbcDataSource();
        innerSource.setURL("jdbc:h2:mem:broker-http-store-outage-" + java.util.UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
        ManagedSchema.initialize(innerSource);
        ToolExecutionRepository inner = new JdbcToolExecutionRepository(innerSource);
        AtomicBoolean failing = new AtomicBoolean(true);
        AtomicReference<String> failingMethod = new AtomicReference<>("findByIdempotencyKey");
        AtomicReference<Throwable> outage = new AtomicReference<>(
                JdbcRepositorySupport.failure(new java.sql.SQLException("simulated outage")));
        List<String> intercepted = java.util.Collections.synchronizedList(
                new java.util.ArrayList<>());
        ToolExecutionRepository gate = (ToolExecutionRepository) Proxy.newProxyInstance(
                RuntimeBrokerHttpControllerTest.class.getClassLoader(),
                new Class<?>[] { ToolExecutionRepository.class },
                (proxy, method, args) -> {
                    if (failing.get() && failingMethod.get().equals(method.getName())) {
                        intercepted.add(method.getName());
                        throw outage.get();
                    }
                    try {
                        return method.invoke(inner, args);
                    } catch (java.lang.reflect.InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        // The JDBC admission guard writes the reservation in its own transaction
        // on the binding DataSource, so the write outage is injected there while
        // the gate keeps reading the healthy store. Both share one database.
        // JDBC の受付ガードはバインディングの DataSource 上の独立したトランザクションで予約を書き込む。
        // そこで書き込み障害を発生させる一方、ゲートは正常なストアから読み続ける。
        // どちらも同じデータベースを使う。
        AtomicBoolean writeOutage = new AtomicBoolean();
        javax.sql.DataSource guardedSource = (javax.sql.DataSource) Proxy.newProxyInstance(
                RuntimeBrokerHttpControllerTest.class.getClassLoader(),
                new Class<?>[] { javax.sql.DataSource.class },
                (proxy, method, args) -> {
                    if (writeOutage.get() && method.getName().equals("getConnection")) {
                        throw new java.sql.SQLException("simulated write outage");
                    }
                    try {
                        return method.invoke(innerSource, args);
                    } catch (java.lang.reflect.InvocationTargetException failure) {
                        throw failure.getCause();
                    }
                });
        var scope = new RuntimeScope("tenant", "workspace", "generation",
                "/workspace", "capability", "workspace");
        var healthyBindings = new JdbcRuntimeBindingRepository(innerSource,
                new AesGcmSecretProtector("test", new byte[32]));
        var healthySessions = new JdbcRuntimeSessionRepository(innerSource);
        var guardedBindings = new JdbcRuntimeBindingRepository(guardedSource,
                new AesGcmSecretProtector("test", new byte[32]));
        var guardedSessions = new JdbcRuntimeSessionRepository(guardedSource);
        var guardedExecutions = new JdbcToolExecutionRepository(guardedSource);
        RuntimeBindingRepository bindings = new GuardedAdmissionBindings(
                healthyBindings, guardedBindings, guardedSessions, guardedExecutions);
        var service = new RuntimeBrokerService(
                id -> CompletableFuture.completedFuture(scope),
                new StaticRuntimeProvisioner(new RuntimeLease("instance",
                        URI.create("http://127.0.0.1:1234"), "token", "lease", 1)), // 【補足】ダミーのワーカー URL（通信は偽の FailingTransport が受ける）
                new FailingTransport(), bindings, healthySessions, gate,
                "broker", Duration.ofMinutes(1), Duration.ofMinutes(1));
        String digest = "sha256:" + "b".repeat(64);
        Map<String, Object> body = Map.of(
                "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                "toolCallId", "call", "requestDigest", digest,
                "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                        "callId", "call", "argsDigest", digest));
        try (Fixture fixture = new Fixture(service)) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            HttpResponse<String> response = fixture.post("/executions:prepare", body);
            assertEquals(503, response.statusCode(), response.body());
            var errorBody = JSON.parseObject(response.body());
            assertEquals("runtime_broker_store_unavailable", errorBody.getString("code"));
            assertTrue(errorBody.getBooleanValue("retryable"));
            // The outage wrote nothing: no reservation survives a failed prepare.
            // 障害のため何も書き込まれず、失敗した prepare の予約は残らない。
            assertNull(inner.findByIdempotencyKey("key"));
            // The retry is safe: the same idempotency key lands once the store answers again.
            // 再試行は安全であり、ストアが再び応答すれば同じ冪等性キーで登録できる。
            failing.set(false);
            Map<String, Object> retryBody = new HashMap<>(body);
            retryBody.put("requestId", "retry");
            HttpResponse<String> retried = fixture.post("/executions:prepare", retryBody);
            assertEquals(200, retried.statusCode(), retried.body());
            String executionCallId = JSON.parseObject(retried.body()).getString("executionCallId");
            ToolExecutionRecord landed = inner.findByIdempotencyKey("key");
            assertEquals(executionCallId, landed.getExecutionCallId());
            // Every route that reads the execution store maps the same outage
            // class the same way: read, start (both variants), cancel, and
            // acknowledge.
            // 実行ストアを読むすべてのルートはこの種別の障害を同じように変換する。読み取り、開始の両方の
            // 形式、キャンセル、受領確認が対象である。
            failingMethod.set("findByExecutionCallId");
            failing.set(true);
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + executionCallId
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> readResponse = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(503, readResponse.statusCode(), readResponse.body());
            var readError = JSON.parseObject(readResponse.body());
            assertEquals("runtime_broker_store_unavailable", readError.getString("code"));
            assertTrue(readError.getBooleanValue("retryable"));
            for (Map<String, Object> startBody : List.<Map<String, Object>>of(
                    Map.of("protocolVersion", 1, "requestId", "start",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"),
                    Map.of("protocolVersion", 1, "requestId", "start-payload",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                            "payloadJson", "{\"toolName\":\"write_file\",\"input\":{}}"))) {
                HttpResponse<String> started = fixture.post(
                        "/executions/" + executionCallId + ":start", startBody);
                assertEquals(503, started.statusCode(), started.body());
                var startError = JSON.parseObject(started.body());
                assertEquals("runtime_broker_store_unavailable", startError.getString("code"));
                assertTrue(startError.getBooleanValue("retryable"));
            }
            HttpResponse<String> cancelled = fixture.post(
                    "/executions/" + executionCallId + ":cancel", Map.of(
                            "protocolVersion", 1, "requestId", "cancel",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(503, cancelled.statusCode(), cancelled.body());
            var cancelError = JSON.parseObject(cancelled.body());
            assertEquals("runtime_broker_store_unavailable", cancelError.getString("code"));
            assertTrue(cancelError.getBooleanValue("retryable"));
            HttpResponse<String> acknowledged = fixture.post(
                    "/executions/" + executionCallId + ":acknowledge", Map.of(
                            "protocolVersion", 1, "requestId", "acknowledge",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime",
                            "receipt", Map.of("executionCallId", executionCallId)));
            assertEquals(503, acknowledged.statusCode(), acknowledged.body());
            var acknowledgeError = JSON.parseObject(acknowledged.body());
            assertEquals("runtime_broker_store_unavailable", acknowledgeError.getString("code"));
            assertTrue(acknowledgeError.getBooleanValue("retryable"));
            // A failed write maps the same way and leaves nothing behind:
            // neither the reservation a fresh prepare would create nor a
            // cancel request on the landed execution. The JDBC write is the
            // admission transaction, so its connection is what fails here.
            // 書き込みの失敗も同様に変換し、何も残さない。新しい prepare の予約も、すでに登録された実行
            // に対するキャンセル要求も残らない。JDBC の書き込みは受付トランザクションなので、ここではその
            // 接続を失敗させる。
            failing.set(false);
            writeOutage.set(true);
            Map<String, Object> writeBody = new HashMap<>(body);
            writeBody.put("requestId", "write");
            writeBody.put("idempotencyKey", "write-key");
            HttpResponse<String> unwritten = fixture.post("/executions:prepare", writeBody);
            assertEquals(503, unwritten.statusCode(), unwritten.body());
            var writeError = JSON.parseObject(unwritten.body());
            assertEquals("runtime_broker_store_unavailable", writeError.getString("code"));
            assertTrue(writeError.getBooleanValue("retryable"));
            assertNull(inner.findByIdempotencyKey("write-key"));
            writeOutage.set(false);
            failing.set(true);
            failingMethod.set("requestCancel");
            HttpResponse<String> uncancelled = fixture.post(
                    "/executions/" + executionCallId + ":cancel", Map.of(
                            "protocolVersion", 1, "requestId", "cancel-write",
                            "harnessSessionId", "harness", "runtimeSessionId", "runtime"));
            assertEquals(503, uncancelled.statusCode(), uncancelled.body());
            var cancelWriteError = JSON.parseObject(uncancelled.body());
            assertEquals("runtime_broker_store_unavailable", cancelWriteError.getString("code"));
            assertTrue(cancelWriteError.getBooleanValue("retryable"));
            assertUnchanged(landed, inner.findByExecutionCallId(executionCallId));
            // A permanent invariant violation is not a store outage: it keeps
            // the non-retryable 500 the HTTP layer gives any other failure.
            // 恒久的な不変条件違反はストア障害ではなく、その他の失敗に対して HTTP 層が返す再試行不可の
            // 500 を維持する。
            outage.set(assertThrows(IllegalStateException.class,
                    () -> new AesGcmSecretProtector("ring-closed-2026", new byte[32])
                            .unprotect("context", new ProtectedSecret("legacy", "unused"))));
            failingMethod.set("findByIdempotencyKey");
            Map<String, Object> invariantBody = new HashMap<>(body);
            invariantBody.put("requestId", "invariant");
            invariantBody.put("idempotencyKey", "invariant-key");
            HttpResponse<String> invariant = fixture.post("/executions:prepare", invariantBody);
            assertEquals(500, invariant.statusCode(), invariant.body());
            var invariantError = JSON.parseObject(invariant.body());
            assertEquals("runtime_broker_internal_error", invariantError.getString("code"));
            assertFalse(invariantError.getBooleanValue("retryable"));
            assertFalse(invariant.body().contains("ring-closed-2026"));
            // Nothing landed or changed while the store was failing, and the
            // gate intercepted only the intended call on each route.
            // ストア障害中に書き込みや変更は一切反映されず、各ルートでゲートが捕捉したのは想定した呼び出し
            // だけである。
            assertUnchanged(landed, inner.findByExecutionCallId(executionCallId));
            assertEquals(List.of("findByIdempotencyKey", "findByExecutionCallId",
                    "findByExecutionCallId", "findByExecutionCallId", "findByExecutionCallId",
                    "findByExecutionCallId", "requestCancel", "findByIdempotencyKey"),
                    intercepted);
            fixture.service.close();
            HttpResponse<String> closed = fixture.post("/runtimes:warm", Map.of(
                    "protocolVersion", 1, "requestId", "closed", "harnessSessionId", "harness"));
            assertEquals(503, closed.statusCode(), closed.body());
            assertEquals("runtime_broker_closed", JSON.parseObject(closed.body()).getString("code"));
        }
    }

    // 【補足】JSON として表現できない値（1e309 は double の範囲外で無限大になる）を含む payload の開始は、
    // 内部エラーではなくクライアント入力エラー（400）として扱うことを確認する。
    @Test
    void startWithAnUnencodablePayloadKeepsItsClientInputMapping() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{\"x\":1e309}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            HttpResponse<String> reserved = fixture.post("/executions:prepare", Map.of(
                    "protocolVersion", 1, "requestId", "prepare", "idempotencyKey", "key",
                    "harnessSessionId", "harness", "runtimeSessionId", "runtime", "turnId", "turn",
                    "toolCallId", "call", "requestDigest", digest,
                    "reference", Map.of("sessionId", "runtime", "promptId", "turn",
                            "callId", "call", "argsDigest", digest)));
            assertEquals(200, reserved.statusCode(), reserved.body());
            String executionCallId = JSON.parseObject(reserved.body()).getString("executionCallId");
            HttpResponse<String> started = fixture.post("/executions/" + executionCallId + ":start", Map.of(
                    "protocolVersion", 1, "requestId", "start", "harnessSessionId", "harness",
                    "runtimeSessionId", "runtime", "payloadJson", payload));
            assertEquals(400, started.statusCode(), started.body());
            var error = JSON.parseObject(started.body());
            assertEquals("runtime_broker_invalid_request", error.getString("code"));
            assertFalse(error.getBooleanValue("retryable"));
        }
    }

    // 【補足】確定済み実行の GET 応答が、決められたキー集合（エンベロープ・status の各フィールド）をすべて含む完全な形で返ることを確認する。
    @Test
    void settledExecutionServesTheFullWireEnvelope() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            String payload = "{\"toolName\":\"write_file\",\"input\":{}}";
            String digest = "sha256:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(payload.getBytes(StandardCharsets.UTF_8)));
            ToolExecutionRecord record = fixture.service.prepareExecution("harness", "runtime", "key",
                    Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                    .toCompletableFuture().join();
            fixture.service.cancelExecution("harness", "runtime", record.getExecutionCallId()).toCompletableFuture().join();
            fixture.service.startExecution("harness", "runtime", record.getExecutionCallId(), payload)
                    .toCompletableFuture().join();
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + record.getExecutionCallId()
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> settled = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, settled.statusCode(), settled.body());
            var body = JSON.parseObject(settled.body());
            assertEquals(Set.of("protocolVersion", "harnessSessionId", "runtimeSessionId",
                    "executionCallId", "status", "runtimeBindingId", "bindingGeneration"), body.keySet());
            assertEquals(1, body.getIntValue("protocolVersion"));
            assertEquals("harness", body.getString("harnessSessionId"));
            assertEquals("runtime", body.getString("runtimeSessionId"));
            assertEquals(record.getExecutionCallId(), body.getString("executionCallId"));
            var status = body.getJSONObject("status");
            assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap",
                    "progress", "result"), status.keySet());
            assertEquals("settled", status.getString("state"));
            assertEquals("cancelled", status.getJSONObject("result").getString("executionStatus"));
            assertTrue(status.getBooleanValue("cancelRequested"));
            assertEquals(0, status.getLongValue("lastSeq"));
            assertEquals(0, status.getLongValue("firstAvailableSeq"));
            assertFalse(status.getBooleanValue("progressGap"));
            assertEquals(List.of(), status.getJSONArray("progress"));
            assertEquals(0, fixture.transport.executions.get());
        }
    }

    // 【補足】進捗シーケンス 7 で確定した実行では、lastSeq / firstAvailableSeq が 7、進捗本体は保持しないので
    // progressGap=true（取りこぼしあり）・progress は空になることを確認する。
    @Test
    void settlesWithProgressSequenceGreaterThanZeroAndPinsTheGapArms() throws Exception {
        try (Fixture fixture = new Fixture()) {
            ToolExecutionRecord prepared = prepareAndAcquire(fixture);
            // Settle at sequence 7 the way runtimes carrying progress do —
            // the production settle paths keep the recorded sequence, so the
            // repository is the honest driver for a non-degenerate record.
            // 進捗を扱う Runtime と同様にシーケンス 7 で確定する。本番の確定経路は記録済みシーケンスを維持
            // するので、初期値だけでない実際に近い記録を作るにはリポジトリを利用する。
            ToolExecutionRecord claimed = fixture.executions.claimDispatch(
                    prepared.getExecutionCallId(), "broker", Duration.ofSeconds(30));
            ToolExecutionRecord settled = fixture.executions.compareAndSet(claimed,
                    claimed.withResult(Map.of("executionStatus", "success"), 7, java.time.Instant.now()),
                    "broker", claimed.getDispatchGeneration());
            org.junit.jupiter.api.Assertions.assertNotNull(settled);
            HttpRequest read = HttpRequest.newBuilder(fixture.uri("/executions/" + prepared.getExecutionCallId()
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> response = fixture.client.send(read, HttpResponse.BodyHandlers.ofString());
            assertEquals(200, response.statusCode(), response.body());
            var status = JSON.parseObject(response.body()).getJSONObject("status");
            assertEquals("settled", status.getString("state"));
            assertEquals(7, status.getLongValue("lastSeq"));
            assertEquals(7, status.getLongValue("firstAvailableSeq"));
            assertTrue(status.getBooleanValue("progressGap"));
            assertEquals(List.of(), status.getJSONArray("progress"));
            assertEquals("success", status.getJSONObject("result").getString("executionStatus"));
        }
    }

    // 【補足】afterSeq（進捗カーソル）は値を検証するだけで、確定済みなら常に status 全体を返すことを確認する。
    @Test
    void acceptsAValidProgressCursorAndServesTheFullStatus() throws Exception {
        try (Fixture fixture = new Fixture()) {
            ToolExecutionRecord prepared = prepareAndAcquire(fixture);
            ToolExecutionRecord claimed = fixture.executions.claimDispatch(
                    prepared.getExecutionCallId(), "broker", Duration.ofSeconds(30));
            ToolExecutionRecord settled = fixture.executions.compareAndSet(claimed,
                    claimed.withResult(Map.of("executionStatus", "success"), 1, java.time.Instant.now()),
                    "broker", claimed.getDispatchGeneration());
            org.junit.jupiter.api.Assertions.assertNotNull(settled);
            for (String cursor : new String[] {"0", "5"}) {
                HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions/" + prepared.getExecutionCallId()
                                + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&afterSeq=" + cursor))
                        .header("Authorization", "Bearer secret").GET().build();
                HttpResponse<String> response = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
                assertEquals(200, response.statusCode(), response.body());
                var status = JSON.parseObject(response.body()).getJSONObject("status");
                // The cursor is validated then ignored: the full settled
                // status always comes back.
                // カーソルは検証するが、その後は使わず、常に確定済みステータス全体を返す。
                assertEquals(Set.of("state", "cancelRequested", "lastSeq", "firstAvailableSeq", "progressGap",
                        "progress", "result"), status.keySet());
                assertEquals(1, status.getLongValue("lastSeq"));
                assertEquals(1, status.getLongValue("firstAvailableSeq"));
                assertTrue(status.getBooleanValue("progressGap"));
                assertEquals(List.of(), status.getJSONArray("progress"));
                assertEquals("success",
                        status.getJSONObject("result").getString("executionStatus"));
            }
        }
    }

    // 【補足】セッションを acquire し、実行を 1 件予約するヘルパー。
    private static ToolExecutionRecord prepareAndAcquire(Fixture fixture) throws Exception {
        String digest = "sha256:" + "b".repeat(64);
        fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
        return fixture.service.prepareExecution("harness", "runtime", "key",
                Map.of("sessionId", "runtime", "promptId", "turn", "callId", "call", "argsDigest", digest))
                .toCompletableFuture().join();
    }

    // 【補足】afterSeq が数値でない・負数なら 400、同じクエリパラメータの重複も 400 で拒否することを確認する。
    @Test
    void rejectsInvalidAfterSeqAndDuplicateQueryFields() throws Exception {
        try (Fixture fixture = new Fixture()) {
            fixture.service.acquire("harness", "runtime", "bootstrap").toCompletableFuture().join();
            for (String query : new String[] {"afterSeq=abc", "afterSeq=-1"}) {
                HttpRequest request = HttpRequest.newBuilder(fixture.uri("/executions/call"
                                + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&" + query))
                        .header("Authorization", "Bearer secret").GET().build();
                HttpResponse<String> response = fixture.client.send(request, HttpResponse.BodyHandlers.ofString());
                assertEquals(400, response.statusCode(), response.body());
                assertTrue(response.body().contains("runtime_broker_invalid_request"), response.body());
                assertTrue(response.body().contains("afterSeq must be a non-negative integer"),
                        response.body());
            }
            HttpRequest duplicate = HttpRequest.newBuilder(fixture.uri("/executions/call"
                            + "?requestId=read&harnessSessionId=harness&runtimeSessionId=runtime&afterSeq=1&afterSeq=2"))
                    .header("Authorization", "Bearer secret").GET().build();
            HttpResponse<String> duplicated = fixture.client.send(duplicate, HttpResponse.BodyHandlers.ofString());
            assertEquals(400, duplicated.statusCode(), duplicated.body());
            assertTrue(duplicated.body().contains("runtime_broker_invalid_request"), duplicated.body());
            assertTrue(duplicated.body().contains("duplicate fields"), duplicated.body());
        }
    }

    // 【補足】Content-Length が上限（8 MiB）を超える要求は、本文を読む前にヘッダーだけで 413 を返すことを確認する。
    // HttpClient では本文を送らない要求を作れないため、生のソケット（java.net.Socket）で HTTP を手書きしている。
    @Test
    void rejectsOversizedContentLengthBeforeReadingTheBody() throws Exception {
        try (Fixture fixture = new Fixture()) {
            URI baseUri = fixture.uri("/tool-sessions:acquire");
            try (java.net.Socket socket = new java.net.Socket(
                    baseUri.getHost(), baseUri.getPort())) {
                // Headers only — the body is never sent. The server must
                // reject from Content-Length alone; streaming the 9 MiB body
                // would race the close and abort the socket on Windows.
                // 本文は送らずヘッダーだけを送る。サーバーは Content-Length だけで拒否する必要がある。9 MiB
                // の本文をストリーミングするとクローズと競合し、Windows ではソケットが中断される。
                byte[] headers = ("POST " + baseUri.getRawPath()
                        + " HTTP/1.1\r\nHost: " + baseUri.getHost() + ":"
                        + baseUri.getPort()
                        + "\r\nAuthorization: Bearer secret"
                        + "\r\nContent-Type: application/json"
                        + "\r\nContent-Length: " + (9 * 1024 * 1024)
                        + "\r\nConnection: close\r\n\r\n")
                        .getBytes(StandardCharsets.UTF_8);
                socket.getOutputStream().write(headers);
                socket.getOutputStream().flush();
                // EOF the write side: the server drains unread request bytes
                // before closing, so it must not wait for the 9 MiB body.
                // 書き込み側に EOF を送る。サーバーは未読の要求データを読み切ってから閉じるため、9 MiB
                // の本文を待たせない。
                socket.shutdownOutput();
                socket.setSoTimeout(30_000);
                String response = new String(
                        socket.getInputStream().readAllBytes(),
                        StandardCharsets.UTF_8);
                assertTrue(response.startsWith("HTTP/1.1 413"), response);
                assertTrue(response.contains("runtime_broker_request_too_large"),
                        response);
            }
        }
    }

    // 【補足】Content-Length の無いチャンク転送（ofInputStream）でも、ちょうど 8 MiB は受け付け（空白だけなので JSON 不正の 400）、
    // 1 バイト超えると 413 になることを確認する。
    @Test
    void enforcesTheRequestLimitForChunkedBodies() throws Exception {
        try (Fixture fixture = new Fixture()) {
            for (int extra : new int[] {0, 1}) {
                byte[] body = new byte[8 * 1024 * 1024 + extra];
                java.util.Arrays.fill(body, (byte) ' ');
                HttpRequest request = HttpRequest.newBuilder(
                        fixture.uri("/tool-sessions:acquire"))
                        .header("Authorization", "Bearer secret")
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofInputStream(
                                () -> new java.io.ByteArrayInputStream(body)))
                        .build();
                HttpResponse<String> response = fixture.client.send(request,
                        HttpResponse.BodyHandlers.ofString());
                assertEquals(extra == 0 ? 400 : 413, response.statusCode(),
                        response.body());
                assertTrue(response.body().contains(extra == 0
                        ? "runtime_broker_invalid_json"
                        : "runtime_broker_request_too_large"), response.body());
            }
        }
    }

    private static Map<String, Object> reference() {
        return Map.of("sessionId", "runtime", "promptId", "turn",
                "callId", "call", "argsDigest", "digest");
    }

    // 【補足】2 つのオーバーロードがあり、ToolExecutionRecord 版と RuntimeSessionRecord 版で同じ観点（識別・version・状態）を比較する。
    /** JDBC reads deserialize a fresh record, so "unchanged" is identity+version+state.
     * JDBC の読み取りは毎回新しい記録を復元するため、「変更なし」は識別情報、バージョン、
     * 状態の一致で判断する。
     */
    private static void assertUnchanged(ToolExecutionRecord expected, ToolExecutionRecord actual) {
        assertTrue(expected.sameIdentity(actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    private static void assertUnchanged(RuntimeSessionRecord expected, RuntimeSessionRecord actual) {
        assertTrue(RuntimeBrokerTestAccess.sameIdentity(expected, actual));
        assertEquals(expected.getVersion(), actual.getVersion());
        assertEquals(expected.getState(), actual.getState());
    }

    // The HTTP face's automatic observation reuses the freshest answer for
    // a short cooldown; a changed Runtime answer is observed once it lapses.
    // HTTP 窓口の自動観測は、短い抑制期間中は最新の応答を再利用し、期間が終われば Runtime の応答の変化
    // を観測する。
    private static void awaitObservationCooldown() throws InterruptedException {
        Thread.sleep(com.alibaba.qwen.code.runtimebroker.service.BrokerServiceTestAccess.UNKNOWN_LOOKUP_COOLDOWN.toMillis()
                + 100);
    }

    // 【補足】テスト用の Broker 一式（H2 DB・リポジトリ・RuntimeBrokerService・HTTP サーバー・HttpClient・偽ワーカー）。
    // try-with-resources で使い、close() でサーバーとクライアントを閉じる。コンストラクタの種類:
    //   - Fixture() / Fixture(v3) / Fixture(v3, resolver, scope): 新しい H2 で構築。v3=true なら公開許可の検証器
    //     （トークン "token" だけを許可）を付ける
    //   - Fixture(service): 障害注入用に組み立て済みのサービスを使う
    //   - Fixture(source, scope, provisioner, broker): 共有 DB 上の別レプリカとして構築（複数レプリカのテスト用）
    // post() は Bearer secret 付きで JSON を POST し、uri() は Broker のルート接頭辞付き URI を返す。
    private static final class Fixture implements AutoCloseable {
        private final FailingTransport transport = new FailingTransport();
        private final HttpClient client = HttpClient.newHttpClient();
        private final ToolExecutionRepository executions;
        private final JdbcRuntimeBindingRepository bindings;
        private final RuntimeBrokerService service;
        private final RuntimeBrokerHttpControllerTestFixture server;

        private Fixture() throws Exception {
            this(false);
        }

        private Fixture(boolean v3) throws Exception {
            this(v3, null);
        }

        private Fixture(boolean v3, HarnessSessionResolver resolverOverride)
                throws Exception {
            this(v3, resolverOverride, defaultScope());
        }

        private Fixture(boolean v3, HarnessSessionResolver resolverOverride,
                RuntimeScope scope) throws Exception {
            var source = new org.h2.jdbcx.JdbcDataSource();
            source.setURL("jdbc:h2:mem:broker-http-" + java.util.UUID.randomUUID()
                    + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE");
            ManagedSchema.initialize(source);
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            this.executions = new JdbcToolExecutionRepository(source);
            RuntimePublicationVerifier verifier = v3 ? new RuntimePublicationVerifier() {
                @Override
                public RuntimePublicationGrant verify(ToolExecutionRecord execution,
                        String publicationId, String token) {
                    assertEquals("pub-1", publicationId);
                    if (!"token".equals(token)) {
                        throw new RuntimeBrokerException(409, "runtime_execution_conflict",
                                "Original publication token changed", false);
                    }
                    return new RuntimePublicationGrant(publicationId, token,
                            "https://publication.example/", Map.of("sessionKey", // 【補足】公開先のダミー URL（実際には使わない）
                                    Map.of("tenantId", "tenant", "sessionId", "harness"),
                                    "turnId", "turn", "executionCallId", execution.getExecutionCallId(),
                                    "bindingGeneration", "1"));
                }

                @Override
                public Map<String, Object> finished(ToolExecutionRecord execution) {
                    return transport.v3Executions.get() == 0 || transport.v3StatusUnsupported ? null
                            : Map.of("executionStatus", "success", "responseParts", java.util.List.of());
                }
            } : null;
            service = new RuntimeBrokerService(
                    resolverOverride != null
                            ? resolverOverride
                            : id -> CompletableFuture.completedFuture(scope),
                    new StaticRuntimeProvisioner(new RuntimeLease("instance",
                            URI.create("http://127.0.0.1:1234"), "token", "lease", 1)), // 【補足】ダミーのワーカー URL（通信は偽の FailingTransport が受ける）
                    transport, bindings,
                    new JdbcRuntimeSessionRepository(source),
                    this.executions,
                    "broker", Duration.ofMinutes(1), Duration.ofMinutes(1), verifier);
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private Fixture(RuntimeBrokerService service) throws Exception {
            this.executions = null;
            this.bindings = null;
            this.service = service;
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private Fixture(DataSource source, RuntimeScope scope, RuntimeProvisioner provisioner, String broker)
                throws Exception {
            bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
            executions = new JdbcToolExecutionRepository(source);
            service = new RuntimeBrokerService(ignored -> CompletableFuture.completedFuture(scope),
                    provisioner, transport, bindings, new JdbcRuntimeSessionRepository(source),
                    executions, broker, Duration.ofMinutes(1), Duration.ofMinutes(1));
            server = new RuntimeBrokerHttpControllerTestFixture("secret", service);
            server.start();
        }

        private static RuntimeScope defaultScope() {
            return new RuntimeScope("tenant", "workspace", "generation",
                    "/workspace", "capability", "workspace");
        }

        private URI uri(String path) {
            return server.getBaseUri().resolve(RuntimeBrokerHttpControllerTestFixture.ROUTE_PREFIX + path);
        }

        private HttpResponse<String> post(String path, Map<String, Object> body) throws Exception {
            return post(path, JSON.toJSONString(body));
        }

        private HttpResponse<String> post(String path, String body) throws Exception {
            return client.send(HttpRequest.newBuilder(uri(path))
                    .header("Authorization", "Bearer secret")
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(body))
                    .build(), HttpResponse.BodyHandlers.ofString());
        }

        @Override
        public void close() throws Exception {
            server.close();
            client.close();
        }
    }

    // 【補足】admitExecution（実行の受付）だけを障害注入用の DataSource 側のリポジトリに振り向け、
    // それ以外は DelegatingBindingRepository により正常な側へ委譲する。
    /**
     * Reads and ordinary writes stay on the healthy store, while the execution
     * admission guard runs on a same-schema DataSource whose connection can be
     * failed, so a write outage is exercised without touching the read paths.
     *
     * 通常の読み書きは引き続き正常なストアを通すが、実行の受付ガードは同じスキーマを使用し接続を意図
     * 的に失敗させられる DataSource 上で動かす。読み取り経路に影響せず書き込み障害を検証できる。
     */
    private static final class GuardedAdmissionBindings extends DelegatingBindingRepository {
        private final JdbcRuntimeBindingRepository guarded;
        private final JdbcRuntimeSessionRepository guardedSessions;
        private final JdbcToolExecutionRepository guardedExecutions;

        GuardedAdmissionBindings(RuntimeBindingRepository healthy,
                JdbcRuntimeBindingRepository guarded,
                JdbcRuntimeSessionRepository guardedSessions,
                JdbcToolExecutionRepository guardedExecutions) {
            super(healthy);
            this.guarded = guarded;
            this.guardedSessions = guardedSessions;
            this.guardedExecutions = guardedExecutions;
        }

        @Override
        public ToolExecutionRecord admitExecution(RuntimeSessionRepository sessions,
                ToolExecutionRepository executions, ToolExecutionRecord candidate) {
            return guarded.admitExecution(guardedSessions, guardedExecutions, candidate);
        }
    }

    // 【補足】ワーカー（runtime）との通信をすべて偽物にした RuntimeTransport。各メソッドの呼び出し回数を AtomicInteger で数え、
    // フィールド（fail, statusUnavailable, v3Unsupported, runtimeStatus, controlResults など）で応答を切り替えられる。
    // 既定（fail=true）では execute が "connection lost" で失敗し、送ったかどうか不明（UNKNOWN）の状況を作る。
    private static final class FailingTransport implements RuntimeTransport {
        private final AtomicInteger acquisitions = new AtomicInteger();
        private final AtomicReference<String> inventoryBinding = new AtomicReference<>();

        @Override
        public CompletionStage<List<Map<String, Object>>> mcpDefinitions(RuntimeBindingRecord runtime) {
            inventoryBinding.set(runtime.getBindingId());
            return CompletableFuture.completedFuture(List.of(Map.of("serverId", "docs", "serverRevision", 1,
                    "definitionDigest", "a".repeat(64), "transport", "stdio")));
        }
        private static final Map<String, Object> MANIFEST = Map.of(
                "tools", java.util.List.of(Map.of("name", "read_file")),
                "capabilityDigest", "a".repeat(64), "policyRevision", "policy");
        private final AtomicInteger executions = new AtomicInteger();
        private final AtomicInteger installs = new AtomicInteger();
        private final AtomicInteger v3Executions = new AtomicInteger();
        private final AtomicInteger v3StatusCalls = new AtomicInteger();
        private final AtomicInteger controls = new AtomicInteger();
        private final AtomicInteger cancellations = new AtomicInteger();
        private final AtomicInteger statusRequests = new AtomicInteger();
        private final AtomicInteger attestations = new AtomicInteger();
        private final AtomicInteger releases = new AtomicInteger();
        private volatile RuntimeBrokerException attestationFailure;
        private boolean statusUnavailable;
        private boolean fail = true;
        private boolean v3Unsupported;
        private boolean v3StatusUnsupported;
        private int v3RefusalStatus = 501;
        private Map<String, Object> lastReference;
        private Map<String, Object> lastControl;
        private RuntimeLease lastControlLease;
        private RuntimeSession lastControlSession;
        private Map<String, Object> runtimeStatus = Map.of("state", "unknown");
        private final Map<String, CompletionStage<Object>> controlResults =
                new HashMap<>();

        @Override
        public CompletionStage<Map<String, Object>> installPublisher(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> publisher, Long writerGeneration) {
            return CompletableFuture.completedFuture(Map.of());
        }

        @Override
        public CompletionStage<Map<String, Object>> acknowledge(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, Map<String, Object> receipt) {
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Map<String, Object>> status(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> reference, long afterSequence) {
            statusRequests.incrementAndGet();
            if (statusUnavailable) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503,
                        "managed_runtime_unavailable", "Runtime is unavailable", true));
            }
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Void> acquire(RuntimeLease lease, RuntimeSession session) {
            acquisitions.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<RuntimeAttestation> attest(RuntimeLease lease, RuntimeProvisionRequest request,
                RuntimeProvisionSeed seed) {
            attestations.incrementAndGet();
            RuntimeBrokerException failure = attestationFailure;
            if (failure != null) {
                return CompletableFuture.failedFuture(failure);
            }
            return CompletableFuture.completedFuture(new RuntimeAttestation(lease.getRuntimeInstanceId(),
                    seed.getGatewayIncarnation(), lease.getLeaseId(), lease.getEpoch(), request.getScope(),
                    seed.getProvisionRequestId(), request.getStorageId()));
        }

        @Override
        public CompletionStage<Object> control(RuntimeLease lease, RuntimeSession session,
                Map<String, Object> operation) {
            lastControl = operation;
            lastControlLease = lease;
            lastControlSession = session;
            controls.incrementAndGet();
            CompletionStage<Object> result = controlResults.get(operation.get("kind"));
            if (result != null) {
                return result;
            }
            return CompletableFuture.completedFuture(
                    "manifest".equals(operation.get("kind")) ? MANIFEST : null);
        }

        @Override
        public CompletionStage<Map<String, Object>> execute(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            executions.incrementAndGet();
            lastReference = reference;
            if (!fail) return CompletableFuture.completedFuture(Map.of("executionStatus", "success", "responseParts", java.util.List.of()));
            return CompletableFuture.failedFuture(new IllegalStateException("connection lost"));
        }

        @Override
        public CompletionStage<Void> installPublication(RuntimeLease lease,
                RuntimeSession session, RuntimePublicationGrant grant) {
            installs.incrementAndGet();
            return CompletableFuture.completedFuture(null);
        }

        @Override
        public CompletionStage<Map<String, Object>> executeV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference,
                Map<String, Object> payload, Map<String, Object> capture) {
            if (v3Unsupported) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(v3RefusalStatus,
                        v3RefusalStatus == 501 ? "runtime_tool_v3_unsupported" : "runtime_execution_conflict",
                        "Tool v3 is unavailable", false));
            }
            v3Executions.incrementAndGet();
            return CompletableFuture.completedFuture(Map.of("state", "executing"));
        }

        @Override
        public CompletionStage<Map<String, Object>> statusV3(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference, long afterSequence) {
            v3StatusCalls.incrementAndGet();
            if (v3StatusUnsupported) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(v3RefusalStatus,
                        v3RefusalStatus == 501 ? "runtime_tool_v3_unsupported" : "runtime_execution_conflict",
                        "Tool v3 status is unavailable", false));
            }
            return CompletableFuture.completedFuture(Map.of("state", "executing"));
        }

        @Override
        public CompletionStage<Map<String, Object>> cancel(RuntimeLease lease,
                RuntimeSession session, Map<String, Object> reference) {
            cancellations.incrementAndGet();
            return CompletableFuture.completedFuture(runtimeStatus);
        }

        @Override
        public CompletionStage<Boolean> release(RuntimeLease lease, RuntimeSession session) {
            releases.incrementAndGet();
            return CompletableFuture.completedFuture(true);
        }
    }
}
