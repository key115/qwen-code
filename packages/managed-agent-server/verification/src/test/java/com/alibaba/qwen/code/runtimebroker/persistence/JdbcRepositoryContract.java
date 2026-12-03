package com.alibaba.qwen.code.runtimebroker.persistence;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.ExecutionTakeoverContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeRecoveryContract;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeSession;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeSessionRepository;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRecord;
import com.alibaba.qwen.code.runtimebroker.ToolExecutionRepository;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.security.SecretProtector;

import javax.sql.DataSource;

import java.math.BigDecimal;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;

import static com.alibaba.qwen.code.runtimebroker.ToolExecutionRecordFixtures.withIdentity;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Contract for the JDBC repositories. It is public so that
 * managed-agent-server can also run it against its Flyway schema.
 *
 * JDBC リポジトリの契約。managed-agent-server からもその Flyway スキーマに対して実行できるよう
 * 公開している。
 *
 * 【補足】このファイルの役割: Runtime Broker の永続化層（JDBC 実装の 3 つの Repository）が満たすべき振る舞いを
 * まとめた「契約テスト（contract test）」。
 * - JdbcRuntimeBindingRepository: ランタイムのバインディング（Broker とワーカーの結び付き）
 * - JdbcRuntimeSessionRepository: ランタイム上の Session
 * - JdbcToolExecutionRepository: ツール実行の台帳
 * JUnit のテストクラスではなく static メソッド verify(DataSource, prefix) を提供し、DB の種類だけを変えて同じ検証を流す。
 * 呼び出し元: runtimebroker/JdbcRepositoryTest.java（H2）、persistence/JdbcRuntimeBrokerMySqlIT.java（本物の MySQL）、
 * managedagent/RuntimeBrokerFlywaySchemaTest.java（Flyway で作ったスキーマ）、managedagent/ManagedAgentMySqlIT.java。
 * 主な検証観点は、複数インスタンス（＝複数 Broker プロセス相当）からの同時実行での一意性、
 * 操作権・配送権のリース（期限付きの排他）と世代番号によるフェンシング（古い所有者の書き込みを拒否する仕組み）、
 * 楽観的ロック（compareAndSet: 版数が一致したときだけ更新）、秘密情報の暗号化保存、偽装記録の拒否。
 * prefix は書き込む全行の ID に付ける接頭辞で、同じ DB で複数回実行しても衝突しないようにする。
 */
public final class JdbcRepositoryContract {
    // 【補足】テストで使う固定時刻（START: 基準時刻、HEALTH: ヘルスチェック時刻）。ミリ秒まで保存されるかの確認にも使う。
    private static final Instant START = Instant.parse(
            "2026-09-20T00:00:00.123Z");
    private static final Instant HEALTH = Instant.parse(
            "2026-09-20T00:00:30.456Z");

    private JdbcRepositoryContract() {
    }

    /**
     * Runs the contract. {@code prefix} namespaces every row it writes, so a
     * shared database needs a prefix that no earlier run used.
     *
     * 契約を検証する。書き込む全行の名前空間に prefix を使うので、データベースを共有する場合は以前の
     * 実行で未使用の接頭辞が必要である。
     */
    public static void verify(DataSource dataSource, String prefix)
            throws Exception {
        // 【補足】検証は次の順に行う（各メソッドの先頭コメント参照）:
        // スキーマ初期化 → バインディング → プロビジョナー種別の往復 → seed 暗号文の不変性 → Session →
        // ツール実行 → 実行のフェンシング → 偽装記録の拒否 → バックグラウンド実行（保持行）→
        // 実行の引き継ぎ（ExecutionTakeoverContract）→ リース期限 → 障害回復（RuntimeRecoveryContract の 3 種）。
        // 回復系の契約は別ファイルに定義され、ここでは JDBC 実装を渡して実行しているだけ。
        verifySchema(dataSource);
        verifyBinding(dataSource, prefix);
        verifyProvisionerKindRoundTrip(dataSource, prefix);
        verifySeedCiphertextIsImmutable(dataSource, prefix);
        verifySession(dataSource, prefix);
        verifyExecution(dataSource, prefix);
        verifyExecutionFences(dataSource, prefix);
        verifyExecutionForgeries(dataSource, prefix);
        verifyBackgroundProcesses(dataSource, prefix + "-holds");
        ExecutionTakeoverContract.verify(new JdbcToolExecutionRepository(dataSource), prefix + "-takeover-scan");
        verifyLeaseDeadlines(dataSource, prefix);
        RuntimeRecoveryContract.verify(new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource), new JdbcToolExecutionRepository(dataSource),
                prefix + "-recovery");
        RuntimeRecoveryContract.verifyBeginSessionRelease(
                new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                prefix + "-release");
        RuntimeRecoveryContract.verifyUnprovenCapture(
                new JdbcRuntimeBindingRepository(dataSource, protector(prefix)),
                new JdbcRuntimeSessionRepository(dataSource),
                new JdbcToolExecutionRepository(dataSource),
                prefix + "-capture");
    }

    /** Writes the pre-recovery schema directly, without using new repositories. （新しいリポジトリを使わず、回復導入前のスキーマを直接書き込む。） */
    // 【補足】Repository を通さず、SQL の INSERT で「回復機能導入前の形」の行（スロット・バインディング・Session・
    // PREPARED/UNKNOWN/SETTLED のツール実行 3 件）を直接作る。古い Broker が書いたデータを新しいコードが
    // 正しく読めるか・移行できるかを検証するテストの前準備として使われる。戻り値はそのバインディングを作った要求。
    public static RuntimeProvisionRequest writeLegacyRows(DataSource source, String prefix) throws SQLException {
        RuntimeScope scope = scope(prefix + "-tenant");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope, prefix + "-harness", "legacy");
        Map<String, Object> placement = new LinkedHashMap<>();
        placement.put("tenant_id", scope.getTenantId());
        placement.put("workspace_id", scope.getWorkspaceId());
        placement.put("workspace_generation", scope.getWorkspaceGeneration());
        placement.put("canonical_cwd", scope.getCanonicalCwd());
        placement.put("capability_digest", scope.getCapabilityDigest());
        placement.put("isolation_class", scope.getIsolationClass());
        Map<String, Object> slot = new LinkedHashMap<>(placement);
        slot.put("request_id", JdbcRepositorySupport.requestKey(request));
        slot.put("isolation_key", request.getIsolationKey());
        slot.put("provisioner_kind", request.getProvisionerKind());
        Map<String, Object> binding = new LinkedHashMap<>(slot);
        slot.put("last_generation", 1);
        slot.put("active_binding_id", prefix + "-binding");
        binding.put("binding_id", prefix + "-binding");
        binding.put("scope_id", JdbcRepositorySupport.scopeKey(scope));
        binding.put("runtime_generation", 1);
        binding.put("binding_state", "PROVISIONING");
        binding.put("attestation_generation", 0);
        binding.put("drain_requested", false);
        binding.put("operation_generation", 0);
        binding.put("record_version", 3);
        binding.put("last_active_at", java.sql.Timestamp.from(START));
        Map<String, Object> session = new LinkedHashMap<>(placement);
        session.put("scope_id", JdbcRepositorySupport.scopeKey(scope));
        session.put("runtime_session_id", prefix + "-session");
        session.put("harness_session_id", prefix + "-harness");
        session.put("turn_kind", "bootstrap");
        session.put("binding_id", prefix + "-binding");
        session.put("runtime_generation", 1);
        session.put("session_state", "READY");
        session.put("record_version", 4);
        session.put("last_active_at", java.sql.Timestamp.from(START));
        try (Connection connection = source.getConnection()) {
            insertLegacy(connection, "ma_runtime_slot", slot);
            insertLegacy(connection, "ma_runtime_binding", binding);
            insertLegacy(connection, "ma_runtime_session", session);
            for (String state : List.of("PREPARED", "UNKNOWN", "SETTLED")) {
                String id = prefix + "-" + state;
                Map<String, Object> execution = new LinkedHashMap<>();
                execution.put("execution_call_id", id);
                execution.put("idempotency_key", id + "-key");
                execution.put("binding_id", prefix + "-binding");
                execution.put("runtime_generation", 1);
                execution.put("harness_session_id", prefix + "-harness");
                execution.put("runtime_session_id", prefix + "-session");
                execution.put("turn_id", "turn");
                execution.put("tool_call_id", "call");
                execution.put("request_digest", "digest");
                execution.put("reference_json", com.alibaba.fastjson2.JSON.toJSONString(Map.of(
                        "sessionId", prefix + "-session", "promptId", "turn", "callId", "call", "argsDigest", "digest")));
                execution.put("execution_state", state);
                execution.put("last_sequence", 2);
                execution.put("cancel_requested", false);
                execution.put("dispatch_generation", 0);
                execution.put("record_version", 5);
                if ("SETTLED".equals(state)) {
                    execution.put("execution_status", "success");
                    execution.put("result_json", "{\"executionStatus\":\"success\"}");
                    execution.put("settled_at", java.sql.Timestamp.from(START));
                }
                insertLegacy(connection, "ma_tool_execution", execution);
            }
        }
        return request;
    }

    // 【補足】Map のキーを列名、値をバインド値として "INSERT INTO table (列...) VALUES (?, ...)" を組み立てて実行する。
    // LinkedHashMap を使っているので列の順序と値の順序が一致する。
    private static void insertLegacy(Connection connection, String table, Map<String, Object> values)
            throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("INSERT INTO " + table + " ("
                + String.join(",", values.keySet()) + ") VALUES ("
                + String.join(",", java.util.Collections.nCopies(values.size(), "?")) + ")")) {
            int index = 1;
            for (Object value : values.values()) {
                statement.setObject(index++, value);
            }
            statement.executeUpdate();
        }
    }

    // Every claim and renewal must persist a whole-second deadline that is
    // at least the configured duration after the precise database clock.
    // すべての操作権の取得と更新で、秒単位の期限を永続化する。その期限はデータベースの精密な現在時刻
    // から少なくとも設定済みの期間だけ先でなければならない。
    // 【補足】バインディングの操作権（claimOperation / renewOperation）と、ツール実行の配送権（claimDispatch / renewDispatch）の
    // 4 つについて確認する。期限は秒単位に切り上げて保存され（DB 列が秒精度でも誤差が出ない）、
    // 切り上げのせいで期限が「設定値より短く」なることがあってはならない（他者に早く奪われると二重実行の原因になる）。
    private static void verifyLeaseDeadlines(DataSource dataSource,
            String prefix) throws Exception {
        Duration lease = Duration.ofMinutes(30);
        JdbcRuntimeBindingRepository bindings =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix), () -> prefix + "-deadline-binding");
        String bindingId = bindings.findOrCreate(new RuntimeProvisionRequest(
                scope(prefix + "-deadline-tenant"), prefix + "-isolation",
                "local-process")).getBindingId();
        Instant before = preciseNow(dataSource);
        RuntimeBindingRecord claimed = bindings.claimOperation(bindingId,
                prefix + "-deadline-owner", lease);
        assertLeaseDeadline(before, lease, claimed.getOperationLeaseUntil());
        before = preciseNow(dataSource);
        RuntimeBindingRecord renewed = bindings.renewOperation(bindingId,
                prefix + "-deadline-owner",
                claimed.getOperationGeneration(), lease);
        assertLeaseDeadline(before, lease, renewed.getOperationLeaseUntil());

        JdbcToolExecutionRepository executions =
                new JdbcToolExecutionRepository(dataSource);
        String executionId = executions.findOrCreate(execution(
                prefix + "-deadline-execution",
                prefix + "-deadline-idempotency",
                prefix + "-deadline-digest")).getExecutionCallId();
        before = preciseNow(dataSource);
        ToolExecutionRecord dispatched = executions.claimDispatch(
                executionId, prefix + "-deadline-dispatcher", lease);
        assertLeaseDeadline(before, lease, dispatched.getDispatchLeaseUntil());
        before = preciseNow(dataSource);
        ToolExecutionRecord renewedDispatch = executions.renewDispatch(
                executionId, prefix + "-deadline-dispatcher",
                dispatched.getDispatchGeneration(), lease);
        assertLeaseDeadline(before, lease,
                renewedDispatch.getDispatchLeaseUntil());
    }

    private static Instant preciseNow(DataSource dataSource)
            throws SQLException {
        try (Connection connection = dataSource.getConnection()) {
            return JdbcRepositorySupport.databaseNowPrecise(connection);
        }
    }

    // 【補足】期限 deadline がちょうど秒単位（ナノ秒部分が 0）で、操作前の DB 時刻 before + リース期間 以上であることを確認する。
    private static void assertLeaseDeadline(Instant before, Duration lease,
            Instant deadline) {
        assertEquals(0, deadline.getNano(), () -> deadline
                + " is not a whole second");
        assertFalse(deadline.isBefore(before.plus(lease)), () -> deadline
                + " is shorter than " + lease + " after " + before);
    }

    // 【補足】スキーマ初期化を 2 回行い、2 回目が既存スキーマの検証だけで成功する（冪等である）ことを確認する。
    private static void verifySchema(DataSource dataSource) {
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
        com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema.initialize(dataSource);
    }

    // 【補足】バインディング Repository の契約。2 つのインスタンス（first / second ＝別々の Broker 相当）を使って:
    // 1. 32 並列で同じ要求の findOrCreate → 作られるバインディングは 1 つだけ（世代 1、seed も 1 つ）
    // 2. 操作権の取得: 極端に短いリース（1ns）は不正。A が取得すると世代 1、A の更新は版数だけ +1、B の取得は null（排他）
    // 3. A のリースを期限切れにすると B が取得でき世代 2 に。以後 A の更新・古い記録での CAS は null（フェンシング）
    // 4. B がワーカーのリース・リソースハンドル・実体検証を記録 → 別インスタンスから読んでも同じ値で、seed は暗号化保存
    // 5. RELEASED にすると有効なバインディングが無くなり、次の findOrCreate で世代 2 の新バインディングができる
    // 6. releaseOperation は所有者と世代の両方が一致したときだけ成功し、失敗時は記録を一切変えない
    // 7. 隔離キー（isolation key）での検索はテナント（スコープ）ごとに分かれる
    // 8. RELEASED の記録を READY に偽装した CAS は IllegalArgumentException
    // 9. seed を持たない旧方式（legacy）でも、ワーカーのトークンは暗号化して保存される
    private static void verifyBinding(DataSource dataSource, String prefix)
            throws Exception {
        RuntimeScope scope = scope(prefix + "-tenant");
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope,
                prefix + "-isolation", "local-process");
        SecretProtector protector = protector(prefix);
        AtomicInteger firstIds = new AtomicInteger();
        AtomicInteger secondIds = new AtomicInteger();
        JdbcRuntimeBindingRepository first =
                new JdbcRuntimeBindingRepository(dataSource, protector,
                        () -> prefix + "-binding-a-"
                                + firstIds.incrementAndGet());
        JdbcRuntimeBindingRepository second =
                new JdbcRuntimeBindingRepository(dataSource, protector,
                        () -> prefix + "-binding-b-"
                                + secondIds.incrementAndGet());

        List<RuntimeBindingRecord> created = invokeConcurrently(32,
                index -> (index % 2 == 0 ? first : second)
                        .findOrCreate(request));
        Set<String> bindingIds = created.stream()
                .map(RuntimeBindingRecord::getBindingId)
                .collect(Collectors.toSet());
        assertEquals(1, bindingIds.size());
        assertEquals(Set.of(1L), created.stream()
                .map(RuntimeBindingRecord::getGeneration)
                .collect(Collectors.toSet()));
        assertEquals(1, created.stream()
                .map(RuntimeBindingRecord::getProvisionSeed)
                .collect(Collectors.toSet()).size());
        String bindingId = bindingIds.iterator().next();
        assertThrows(IllegalArgumentException.class,
                () -> first.claimOperation(bindingId, prefix + "-owner-a",
                        Duration.ofNanos(1)));

        RuntimeBindingRecord ownerA = first.claimOperation(bindingId,
                prefix + "-owner-a", Duration.ofMinutes(30));
        assertNotNull(ownerA);
        assertEquals(1, ownerA.getOperationGeneration());
        RuntimeBindingRecord renewedA = first.renewOperation(bindingId,
                prefix + "-owner-a", ownerA.getOperationGeneration(),
                Duration.ofMinutes(30));
        assertEquals(ownerA.getOperationGeneration(),
                renewedA.getOperationGeneration());
        assertEquals(ownerA.getVersion() + 1, renewedA.getVersion());
        assertNull(second.claimOperation(bindingId, prefix + "-owner-b",
                Duration.ofMinutes(30)));
        expire(dataSource, "ma_runtime_binding",
                "operation_lease_until", "binding_id", bindingId);

        RuntimeBindingRecord ownerB = second.claimOperation(bindingId,
                prefix + "-owner-b", Duration.ofMinutes(30));
        assertEquals(2, ownerB.getOperationGeneration());
        assertNull(first.renewOperation(bindingId, prefix + "-owner-a",
                ownerA.getOperationGeneration(), Duration.ofMinutes(30)));
        RuntimeBindingRecord renewedB = second.renewOperation(bindingId,
                prefix + "-owner-b", ownerB.getOperationGeneration(),
                Duration.ofMinutes(30));
        assertNull(first.compareAndSet(ownerA,
                ownerA.withDrainRequested(true, START)));

        RuntimeProvisionSeed seed = renewedB.getProvisionSeed();
        assertNotNull(seed);
        RuntimeLease lease = new RuntimeLease(seed.getProvisionalRuntimeId(),
                URI.create("http://127.0.0.1:4096"), seed.getToken(), // 【補足】seed のトークンでワーカーのリースを作る
                seed.getLeaseId(), seed.getEpoch());
        RuntimeResourceHandle handle = new RuntimeResourceHandle(
                "local-process", 1, Map.of("pid", 42,
                        "generationDirectory", "/runtime/generation"));
        RuntimeBindingRecord ready = second.compareAndSet(renewedB,
                renewedB.withResourceHandle(handle, START)
                        .withAttestation(lease, handle, START, START));
        RuntimeBindingRecord healthy = second.compareAndSet(ready,
                ready.withLastHealthAt(HEALTH, START)
                        .withDrainRequested(true, START));
        RuntimeBindingRecord persistedReady = first.findById(bindingId);
        assertTrue(persistedReady.isDrainRequested());
        assertEquals(HEALTH, persistedReady.getLastHealthAt());
        assertEquals(seed.getToken(),
                persistedReady.getLease().getToken());
        assertEquals(seed, persistedReady.getProvisionSeed());
        assertEquals(handle, persistedReady.getResourceHandle());
        assertEquals(1, persistedReady.getAttestationGeneration());
        assertEquals(START, persistedReady.getLastReconciledAt());
        assertSeedEncrypted(dataSource, bindingId, seed.getToken());
        RuntimeBindingRecord released = second.compareAndSet(healthy,
                healthy.withState(RuntimeBindingRecord.State.RELEASED, lease,
                        START));
        assertFalse(released.isActive());
        assertNull(first.findActive(request));

        RuntimeBindingRecord next = first.findOrCreate(request);
        assertEquals(2, next.getGeneration());
        assertTrue(next.isActive());
        JdbcRuntimeBindingRepository reconstructed =
                new JdbcRuntimeBindingRepository(dataSource, protector);
        assertEquals(next.getBindingId(), reconstructed.findActive(request)
                .getBindingId());

        RuntimeBindingRecord claimedNext = first.claimOperation(
                next.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(claimedNext);
        assertNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-b",
                claimedNext.getOperationGeneration()));
        assertNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-a",
                claimedNext.getOperationGeneration() + 1));
        RuntimeBindingRecord stillClaimed = first.findById(
                next.getBindingId());
        assertEquals(claimedNext.getOperationOwner(),
                stillClaimed.getOperationOwner());
        assertEquals(claimedNext.getOperationGeneration(),
                stillClaimed.getOperationGeneration());
        assertEquals(claimedNext.getOperationLeaseUntil(),
                stillClaimed.getOperationLeaseUntil());
        assertEquals(claimedNext.getVersion(), stillClaimed.getVersion());
        assertNotNull(first.releaseOperation(next.getBindingId(),
                prefix + "-owner-a",
                claimedNext.getOperationGeneration()));
        assertNull(first.findById(next.getBindingId()).getOperationOwner());
        assertNotNull(second.claimOperation(next.getBindingId(),
                prefix + "-owner-b", Duration.ofMinutes(30)));
        assertNotNull(second.releaseOperation(next.getBindingId(),
                prefix + "-owner-b",
                claimedNext.getOperationGeneration() + 1));

        RuntimeScope otherScope = scope(prefix + "-other-tenant");
        RuntimeProvisionRequest otherRequest = new RuntimeProvisionRequest(
                otherScope, prefix + "-isolation");
        RuntimeBindingRecord other = second.findOrCreate(otherRequest);
        assertFalse(next.getBindingId().equals(other.getBindingId()));
        assertEquals(List.of(next.getBindingId()), first
                .findActiveByIsolationKey(scope, prefix + "-isolation")
                .stream().map(RuntimeBindingRecord::getBindingId).toList());
        assertEquals(List.of(other.getBindingId()), first
                .findActiveByIsolationKey(otherScope,
                        prefix + "-isolation")
                .stream().map(RuntimeBindingRecord::getBindingId).toList());

        RuntimeBindingRecord forged = released.withState(
                RuntimeBindingRecord.State.READY, lease, START);
        assertThrows(IllegalArgumentException.class,
                () -> second.compareAndSet(forged,
                        forged.withDrainRequested(true, START)));

        RuntimeBindingRecord legacy = first.findOrCreate(otherRequest);
        RuntimeBindingRecord legacyClaim = first.claimOperation(
                legacy.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(legacyClaim);
        RuntimeLease legacyLease = new RuntimeLease(prefix + "-legacy",
                URI.create("http://127.0.0.1:4097"), prefix + "-legacy-token", // 【補足】seed を使わない旧方式のトークン
                prefix + "-legacy-lease", 1);
        RuntimeBindingRecord legacyReady = first.compareAndSet(legacyClaim,
                legacyClaim.withState(RuntimeBindingRecord.State.READY,
                        legacyLease, START));
        assertNotNull(legacyReady);
        assertNull(legacyReady.getProvisionSeed());
        assertEquals(prefix + "-legacy-token", first
                .findById(legacy.getBindingId()).getLease().getToken());
        assertLegacyTokenEncrypted(dataSource, legacy.getBindingId(),
                prefix + "-legacy-token");
    }

    // 【補足】200 文字のプロビジョナー種別名が切り詰められずに保存・読み出しできる（列の長さが十分）ことを確認する。
    private static void verifyProvisionerKindRoundTrip(DataSource dataSource,
            String prefix) {
        String provisionerKind = "0123456789".repeat(20);
        assertEquals(200, provisionerKind.length());
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope(prefix + "-kind-tenant"), prefix + "-kind-isolation",
                provisionerKind);
        JdbcRuntimeBindingRepository repository =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix));

        RuntimeBindingRecord created = repository.findOrCreate(request);
        assertEquals(provisionerKind,
                created.getRequest().getProvisionerKind());
        RuntimeBindingRecord active = repository.findActive(request);
        assertEquals(created.getBindingId(), active.getBindingId());
        assertEquals(provisionerKind,
                active.getRequest().getProvisionerKind());
    }

    // 【補足】プロビジョニング seed の暗号文は作成時に一度だけ書き込まれ、操作権の取得・更新で書き直されない
    // （AES-GCM は毎回 IV が変わるので、再暗号化されれば暗号文が変わってしまう）ことを確認する。
    private static void verifySeedCiphertextIsImmutable(
            DataSource dataSource, String prefix) throws Exception {
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(
                scope(prefix + "-seed-tenant"), prefix + "-seed-isolation",
                "local-process");
        AtomicInteger ids = new AtomicInteger();
        JdbcRuntimeBindingRepository repository =
                new JdbcRuntimeBindingRepository(dataSource,
                        protector(prefix),
                        () -> prefix + "-seed-binding-"
                                + ids.incrementAndGet());
        RuntimeBindingRecord created = repository.findOrCreate(request);
        assertNotNull(created.getProvisionSeed());
        String stored = seedCiphertext(dataSource, created.getBindingId());
        assertNotNull(stored);

        RuntimeBindingRecord claimed = repository.claimOperation(
                created.getBindingId(), prefix + "-owner-a",
                Duration.ofMinutes(30));
        assertNotNull(claimed);
        assertNotNull(repository.renewOperation(created.getBindingId(),
                prefix + "-owner-a", claimed.getOperationGeneration(),
                Duration.ofMinutes(30)));

        assertEquals(stored, seedCiphertext(dataSource,
                created.getBindingId()));
    }

    private static String seedCiphertext(DataSource dataSource,
            String bindingId) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT provision_seed_ciphertext "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                return result.getString(1);
            }
        }
    }

    // 【補足】DB の生の列を読み、旧方式のトークンが暗号文として保存され（平文を含まない）、暗号鍵 ID も記録されていることを確認する。
    private static void assertLegacyTokenEncrypted(DataSource dataSource,
            String bindingId, String token) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT runtime_credential_ciphertext, "
                                + "runtime_credential_key_id "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                assertNotNull(result.getString(1));
                assertFalse(result.getString(1).contains(token));
                assertNotNull(result.getString(2));
            }
        }
    }

    // 【補足】Session Repository の契約:
    // 1. 16 並列で同じ Session の findOrCreate → 1 件だけ作られ、バインディングの有効 Session 数は 1
    // 2. 同じ Session ID で Harness が違う要求は IllegalArgumentException（別人による乗っ取りを防ぐ）
    // 3. テナント（スコープ）が違えば同じ Session ID でも別の Session として共存でき、findById もスコープごとに区別する
    // 4. RELEASED にすると有効数は 0。RELEASED を READY に偽装した記録での CAS は IllegalArgumentException
    private static void verifySession(DataSource dataSource, String prefix)
            throws Exception {
        JdbcRuntimeSessionRepository first =
                new JdbcRuntimeSessionRepository(dataSource);
        JdbcRuntimeSessionRepository second =
                new JdbcRuntimeSessionRepository(dataSource);
        RuntimeScope scope = scope(prefix + "-session-tenant");
        RuntimeSession session = new RuntimeSession(prefix + "-harness",
                prefix + "-session", "bootstrap", scope);
        RuntimeSessionRecord candidate = new RuntimeSessionRecord(session,
                prefix + "-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);

        List<RuntimeSessionRecord> created = invokeConcurrently(16,
                index -> (index % 2 == 0 ? first : second)
                        .findOrCreate(candidate));
        assertEquals(Set.of(prefix + "-session-binding"), created.stream()
                .map(RuntimeSessionRecord::getBindingId)
                .collect(Collectors.toSet()));
        assertEquals(1, first.countActiveByBinding(
                prefix + "-session-binding", 1));

        RuntimeSessionRecord conflicting = new RuntimeSessionRecord(
                new RuntimeSession(prefix + "-different-harness",
                        prefix + "-session", "bootstrap", scope),
                prefix + "-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(conflicting));

        RuntimeScope otherScope = scope(prefix + "-session-other-tenant");
        RuntimeSessionRecord other = new RuntimeSessionRecord(
                new RuntimeSession(prefix + "-harness",
                        prefix + "-session", "bootstrap", otherScope),
                prefix + "-other-session-binding", 1,
                RuntimeSessionRecord.State.ACQUIRING, 0, START);
        assertEquals(other.getBindingId(), second.findOrCreate(other)
                .getBindingId());
        assertEquals(candidate.getBindingId(), second.findById(scope,
                prefix + "-session").getBindingId());
        assertEquals(other.getBindingId(), first.findById(otherScope,
                prefix + "-session").getBindingId());

        RuntimeSessionRecord released = second.compareAndSet(candidate,
                candidate.withState(RuntimeSessionRecord.State.RELEASED,
                        START));
        assertEquals(0, first.countActiveByBinding(
                prefix + "-session-binding", 1));
        RuntimeSessionRecord forged = released.withState(
                RuntimeSessionRecord.State.READY, START);
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(forged,
                        forged.withState(
                                RuntimeSessionRecord.State.RELEASING,
                                START)));
    }

    // 【補足】テナント ID だけを変えたテスト用スコープを作る（他の項目は固定値）。テナントを変えれば別の配置単位になる。
    private static RuntimeScope scope(String tenant) {
        return new RuntimeScope(tenant, "workspace", "generation",
                "/workspace", "capability", "session");
    }

    /**
     * The durable scan that rediscovers hold rows after a Broker restart
     * carries both hold families (#13889 review R1-47). Paging one row at a
     * time also pins the cursor rule: a page whose rows are all settled
     * non-hold rows must advance, or the scan stops before the other
     * family.
     *
     * Broker 再起動後に保持行を再発見する永続ストアの走査は、両方の保持種別を対象にする（#13889
     * レビュー R1-47）。1 行ずつのページ送りで、確定済みの非保持行しかないページでもカーソルを進める
     * 規則を確認する。進めなければ、もう一方の種別に届く前に走査が終わる。
     *
     * 【補足】保持行の 2 種類は、バックグラウンドの Shell プロセス（background_v3_process）と
     * モニター（background_v3_monitor）。確定済みのプロセス行 3 件と PREPARED の通常行 1 件を「ノイズ」として混ぜ、
     * 1 件ずつ最大 20 ページ走査した結果が、未確定の 2 件（shell と monitor）とちょうど一致することを確認する。
     */
    private static void verifyBackgroundProcesses(DataSource dataSource,
            String prefix) {
        var bindings = new JdbcRuntimeBindingRepository(dataSource,
                protector(prefix));
        var sessions = new JdbcRuntimeSessionRepository(dataSource);
        var executions = new JdbcToolExecutionRepository(dataSource);
        var fixture = new RuntimeRecoveryContract.Fixture(bindings, sessions,
                executions, prefix);
        String shell = admitHoldRow(bindings, sessions, executions, fixture,
                "shell", "background_v3_process", false);
        String monitor = admitHoldRow(bindings, sessions, executions, fixture,
                "monitor", "background_v3_monitor", false);
        for (int index = 0; index < 3; index++) {
            admitHoldRow(bindings, sessions, executions, fixture,
                    "settled-" + index, "background_v3_process", true);
        }
        // A PREPARED non-hold row survives the SQL state window but not the
        // family filter, so a page can be fully filtered at the row level
        // (#13930 R1-47 verification).
        // PREPARED の非保持行は SQL の状態条件を通るが、種別の絞り込みで除外される。このため行単位の検査
        // で 1 ページの全行が除外されうる（#13930 R1-47 検証）。
        fixture.prepare("filler-4");
        java.util.Set<String> found = new java.util.LinkedHashSet<>();
        String after = null;
        for (int page = 0; page < 20; page++) {
            List<ToolExecutionRecord> batch = executions
                    .findBackgroundProcesses(fixture.session, after, 1);
            if (batch.isEmpty()) {
                break;
            }
            assertEquals(1, batch.size());
            found.add(batch.getFirst().getExecutionCallId());
            after = batch.getFirst().getExecutionCallId();
        }
        assertEquals(Set.of(shell, monitor), found);
    }

    // 【補足】保持行を 1 件作る補助メソッド。
    // 1. 起動要求のツール実行（invocation）を作り、すぐに確定させる（ツール呼び出し自体は「起動した」で終わる）
    // 2. その実行から派生したプロセス行（ID は "<invocation>:process"、dispatchMode と processOf を持つ）を受け入れる
    // 3. settle=true なら、プロセス行も確定済み（終了済み）にする
    // 戻り値はプロセス行の実行 ID。
    private static String admitHoldRow(RuntimeBindingRepository bindings,
            RuntimeSessionRepository sessions,
            ToolExecutionRepository executions,
            RuntimeRecoveryContract.Fixture fixture, String suffix,
            String dispatchMode, boolean settle) {
        ToolExecutionRecord invocation = fixture.prepare(suffix);
        executions.settlePrepared(invocation,
                Map.of("state", "exited", "executionStatus", "success"),
                Instant.now());
        String harness = fixture.session.getSession().getHarnessSessionId();
        String runtime = fixture.session.getRuntimeSessionId();
        String processId = invocation.getExecutionCallId() + ":process";
        ToolExecutionRecord process = ToolExecutionRecord.prepared(processId,
                processId, fixture.binding.getBindingId(),
                fixture.binding.getGeneration(), harness, runtime, "turn",
                suffix, "digest",
                Map.of("dispatchMode", dispatchMode, "processOf",
                        invocation.getExecutionCallId(), "sessionId", runtime,
                        "promptId", "turn", "callId", suffix,
                        "argsDigest", "digest"));
        ToolExecutionRecord admitted = bindings.admitExecution(sessions,
                executions, process);
        if (settle) {
            executions.settlePrepared(admitted,
                    Map.of("state", "exited", "executionStatus", "success"),
                    Instant.now());
        }
        return processId;
    }

    // 【補足】prefix の UTF-8 バイト列を繰り返して 32 バイトの鍵を作り、AES-GCM の SecretProtector を返す。
    // 同じ prefix なら同じ鍵になるので、別インスタンスの Repository 同士でも暗号文を相互に復号できる。
    private static SecretProtector protector(String prefix) {
        byte[] key = new byte[32];
        byte[] source = prefix.getBytes(java.nio.charset.StandardCharsets
                .UTF_8);
        for (int index = 0; index < key.length; index++) {
            key[index] = source[index % source.length];
        }
        return new AesGcmSecretProtector(prefix + "-key", key);
    }

    // 【補足】DB の生の列を読み、プロビジョニング seed が暗号文で保存され（トークンの平文を含まない）、鍵 ID が記録されていることを確認する。
    private static void assertSeedEncrypted(DataSource dataSource,
            String bindingId, String token) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "SELECT provision_seed_ciphertext, credential_key_id "
                                + "FROM ma_runtime_binding "
                                + "WHERE binding_id = ?")) {
            statement.setString(1, bindingId);
            try (ResultSet result = statement.executeQuery()) {
                assertTrue(result.next());
                assertNotNull(result.getString(1));
                assertFalse(result.getString(1).contains(token));
                assertNotNull(result.getString(2));
            }
        }
    }

    // 【補足】ツール実行 Repository の中核の契約。長いので段落ごとに【補足】を付けている。大まかな流れ:
    // 1. 冪等性: 同じ冪等性キーで 32 並列に findOrCreate → 実行は 1 件だけ
    // 2. 配送権（claimDispatch）の排他・再取得・更新と、状態遷移の制約（EXECUTING から PREPARED/DISPATCHING へ戻せない）
    // 3. 楽観的ロック: 古い版数や別の配送役による CAS は null
    // 4. キャンセル要求 → 配送リース切れで UNKNOWN（結果不明）へ → resolveUnknown で確定
    // 5. 冪等性キーで再検索でき、内容の違う再要求は元の実行を返す（sameRequest は false）
    // 6. 実行 ID の大文字小文字を区別する
    // 7. 参照（reference）・結果（result）の JSON が型・null・巨大な数値まで含めて正確に往復する
    // 8. 以降、結果の確定・ジャーナル・保持行などの詳細（後半の【補足】参照）
    private static void verifyExecution(DataSource dataSource, String prefix)
            throws Exception {
        JdbcToolExecutionRepository first =
                new JdbcToolExecutionRepository(dataSource);
        JdbcToolExecutionRepository second =
                new JdbcToolExecutionRepository(dataSource);
        String idempotencyKey = prefix + "-idempotency";

        List<ToolExecutionRecord> created = invokeConcurrently(32,
                index -> (index % 2 == 0 ? first : second).findOrCreate(
                        execution(prefix + "-execution-" + index,
                                idempotencyKey, prefix + "-digest")));
        Set<String> executionIds = created.stream()
                .map(ToolExecutionRecord::getExecutionCallId)
                .collect(Collectors.toSet());
        assertEquals(1, executionIds.size());
        String executionId = executionIds.iterator().next();
        assertThrows(IllegalArgumentException.class,
                () -> first.claimDispatch(executionId,
                        prefix + "-dispatcher-a", Duration.ofNanos(1)));

        // 【補足】配送権の取得: A が取得すると配送世代 1。A の再取得は同じ世代・同じ版数（冪等）。B の取得は null で、
        // 記録は A 所有の DISPATCHING のまま。A の更新（renewDispatch）は世代を変えず版数だけ +1。
        ToolExecutionRecord ownerA = first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        assertEquals(1, ownerA.getDispatchGeneration());
        ToolExecutionRecord reclaimedA = first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        assertEquals(ownerA.getDispatchGeneration(),
                reclaimedA.getDispatchGeneration());
        assertEquals(ownerA.getVersion(), reclaimedA.getVersion());
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord stillOwnedByA = second.findByExecutionCallId(
                executionId);
        assertEquals(ToolExecutionRecord.State.DISPATCHING,
                stillOwnedByA.getState());
        assertEquals(ownerA.getVersion(), stillOwnedByA.getVersion());
        ToolExecutionRecord renewedA = first.renewDispatch(executionId,
                prefix + "-dispatcher-a", ownerA.getDispatchGeneration(),
                Duration.ofMinutes(30));
        assertEquals(ownerA.getDispatchGeneration(),
                renewedA.getDispatchGeneration());
        assertEquals(ownerA.getVersion() + 1, renewedA.getVersion());
        // 【補足】EXECUTING へ進めた後は、PREPARED や DISPATCHING へ戻す遷移を IllegalArgumentException で拒否する（後戻り禁止）。
        // 版数が古い記録での CAS、別の配送役（dispatcher-b）名義での CAS は、競合として null（更新なし）になる。
        ToolExecutionRecord executing = first.compareAndSet(renewedA,
                renewedA.withState(ToolExecutionRecord.State.EXECUTING,
                        false),
                prefix + "-dispatcher-a",
                renewedA.getDispatchGeneration());
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(executing,
                        executing.withState(
                                ToolExecutionRecord.State.PREPARED, false),
                        prefix + "-dispatcher-a",
                        executing.getDispatchGeneration()));
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(executing,
                        executing.withState(
                                ToolExecutionRecord.State.DISPATCHING,
                                false),
                        prefix + "-dispatcher-a",
                        executing.getDispatchGeneration()));
        ToolExecutionRecord staleVersion = executing.withVersion(
                executing.getVersion() - 1);
        assertNull(first.compareAndSet(staleVersion, staleVersion,
                prefix + "-dispatcher-a",
                executing.getDispatchGeneration()));
        assertNull(first.compareAndSet(executing,
                executing.withState(ToolExecutionRecord.State.EXECUTING,
                        false),
                prefix + "-dispatcher-b",
                executing.getDispatchGeneration()));
        // 【補足】キャンセル要求: 実行中の行は CANCEL_REQUESTED になる（古い版数での要求は null）。
        // キャンセル要求中も「稼働中」とみなされ、hasActiveByRuntimeSession / hasActiveByBinding は該当 Session・
        // バインディング・世代でだけ true を返す。
        ToolExecutionRecord cancelling = second.requestCancel(executionId,
                executing.getVersion());
        assertEquals(ToolExecutionRecord.State.CANCEL_REQUESTED,
                cancelling.getState());
        assertNull(second.requestCancel(executionId,
                cancelling.getVersion() - 1));
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        assertTrue(second.hasActiveByRuntimeSession(
                prefix + "-runtime-session"));
        assertFalse(second.hasActiveByRuntimeSession(
                prefix + "-other-runtime-session"));
        assertTrue(second.hasActiveByBinding(prefix + "-binding", 1));
        assertFalse(second.hasActiveByBinding(prefix + "-other-binding", 1));
        assertFalse(second.hasActiveByBinding(prefix + "-binding", 2));
        // 【補足】A の配送リースを期限切れにする。実行中だった（ツールが本当に動いたか分からない）行は、
        // 他者に引き継がれて再実行されるのではなく UNKNOWN（結果不明）になり、配送役は A のまま記録される。
        // 以後は誰も配送権を取れず、A の更新や古い記録での結果書き込みも null。resolveUnknown で結果を確定させると稼働中ではなくなる。
        // 二重実行を避けるため「分からないものは再実行しない」という安全側の設計。
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id", executionId);

        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord unknown = second.findByExecutionCallId(
                executionId);
        assertEquals(ToolExecutionRecord.State.UNKNOWN, unknown.getState());
        assertEquals(prefix + "-dispatcher-a", unknown.getDispatchOwner());
        assertTrue(unknown.isCancelRequested());
        assertNull(second.claimDispatch(executionId,
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        assertNull(first.renewDispatch(executionId,
                prefix + "-dispatcher-a", ownerA.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.compareAndSet(cancelling,
                cancelling.withResult(result("error"), 1, START),
                prefix + "-dispatcher-a",
                cancelling.getDispatchGeneration()));
        Map<String, Object> result = result("cancelled");
        ToolExecutionRecord settled = second.resolveUnknown(unknown, result,
                START);
        assertEquals(result, settled.getResult());
        assertFalse(first.hasActiveByRuntimeSession(
                prefix + "-runtime-session"));
        assertFalse(first.hasActiveByBinding(prefix + "-binding", 1));
        assertNull(first.claimDispatch(executionId,
                prefix + "-dispatcher-a", Duration.ofMinutes(1)));

        // 【補足】新しいインスタンスから読み直しても確定結果が残っていること、冪等性キーで同じ実行が見つかること、
        // 同じ冪等性キーで内容（digest）の違う要求を出すと新規作成されず元の実行が返り、sameRequest() が false になる
        // （呼び出し側はこれで「キーの使い回し」を検出できる）ことを確認する。
        JdbcToolExecutionRepository reconstructed =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord restored = reconstructed
                .findByExecutionCallId(executionId);
        assertEquals("cancelled", restored.getExecutionStatus());
        assertEquals(result, restored.getResult());
        assertEquals(executionId, reconstructed.findByIdempotencyKey(
                idempotencyKey).getExecutionCallId());
        ToolExecutionRecord changed = execution(prefix + "-changed",
                idempotencyKey, prefix + "-changed-digest");
        ToolExecutionRecord original = reconstructed.findOrCreate(changed);
        assertEquals(executionId, original.getExecutionCallId());
        assertFalse(original.sameRequest(changed));

        // 【補足】大文字小文字だけが違う実行 ID は別の実行として共存できる（MySQL の照合順序で同一視しない）。
        String lowercaseId = prefix + "-case-execution";
        String uppercaseId = prefix + "-CASE-EXECUTION";
        ToolExecutionRecord lowercase = first.findOrCreate(execution(
                lowercaseId, prefix + "-case-lower-idempotency",
                prefix + "-case-lower-digest"));
        ToolExecutionRecord uppercase = first.findOrCreate(execution(
                uppercaseId, prefix + "-case-upper-idempotency",
                prefix + "-case-upper-digest"));
        assertEquals(lowercaseId, lowercase.getExecutionCallId());
        assertEquals(uppercaseId, uppercase.getExecutionCallId());
        assertEquals(lowercaseId, second.findByExecutionCallId(lowercaseId)
                .getExecutionCallId());
        assertEquals(uppercaseId, second.findByExecutionCallId(uppercaseId)
                .getExecutionCallId());

        // 【補足】参照（reference）JSON の型の往復。long、null 値、"$ref" や "@type" を含む Map（JSON ライブラリが
        // 特別扱いしがちなキー）、巨大・高精度の BigDecimal、float/double、入れ子の Map・null を含むリストを入れて、
        // 保存→別インスタンスで読み直し後も sameRequest() が true になる（＝同じ要求と判定される）ことを確認する。
        // 一方、NaN・無限大（JSON で表現できない）や、小数部 2049 桁（読み戻せない長さ）の値は作成時点で拒否する。
        String typesKey = prefix + "-types-idempotency";
        Map<String, Object> typedReference = new LinkedHashMap<>();
        typedReference.put("sessionId", prefix + "-types-runtime-session");
        typedReference.put("promptId", prefix + "-types-turn");
        typedReference.put("callId", prefix + "-types-tool");
        typedReference.put("argsDigest", prefix + "-types-digest");
        typedReference.put("attempt", 1L);
        typedReference.put("note", null);
        typedReference.put("schema", Map.of("$ref", "$"));
        Map<String, Object> jsonLdReference = new LinkedHashMap<>();
        jsonLdReference.put("@type", List.of("Product", "Thing"));
        jsonLdReference.put("name", "widget");
        typedReference.put("jsonLd", jsonLdReference);
        Map<String, Object> untypedReference = new LinkedHashMap<>();
        untypedReference.put("@type", null);
        untypedReference.put("name", "widget");
        typedReference.put("untyped", untypedReference);
        typedReference.put("scale",
                new BigDecimal("1.2345678901234567890123E+30"));
        typedReference.put("fraction",
                new BigDecimal("0." + "1".repeat(2048)));
        typedReference.put("ratio", 162544.13f);
        typedReference.put("weight", -1363683.0538119469d);
        // Numbers nested in a map or a list come back as other subtypes too,
        // and a null list item must survive the round trip.
        // Map やリスト内の数値も別のサブタイプとして戻る。リスト内の null 要素は往復後も残る必要がある。
        typedReference.put("nested", Map.of("attempt", 1L));
        typedReference.put("list", Arrays.asList(1L, null, "x"));
        for (Number nonFinite : List.of(Double.NaN,
                Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY,
                Float.NaN, Float.POSITIVE_INFINITY,
                Float.NEGATIVE_INFINITY)) {
            Map<String, Object> invalidReference = new LinkedHashMap<>(
                    typedReference);
            invalidReference.put("attempt", nonFinite);
            assertThrows(IllegalArgumentException.class,
                    () -> ToolExecutionRecord.prepared(
                            prefix + "-invalid-types-execution", typesKey,
                            prefix + "-types-binding", 1,
                            prefix + "-types-harness",
                            prefix + "-types-runtime-session",
                            prefix + "-types-turn", prefix + "-types-tool",
                            prefix + "-types-digest", invalidReference));
        }
        Map<String, Object> unreadableReference = new LinkedHashMap<>(
                typedReference);
        unreadableReference.put("fraction",
                new BigDecimal("0." + "1".repeat(2049)));
        assertThrows(IllegalArgumentException.class,
                () -> ToolExecutionRecord.prepared(
                        prefix + "-unreadable-types-execution",
                        prefix + "-unreadable-types-idempotency",
                        prefix + "-types-binding", 1,
                        prefix + "-types-harness",
                        prefix + "-types-runtime-session",
                        prefix + "-types-turn", prefix + "-types-tool",
                        prefix + "-types-digest", unreadableReference));
        ToolExecutionRecord typedCandidate = ToolExecutionRecord.prepared(
                prefix + "-types-execution", typesKey,
                prefix + "-types-binding", 1, prefix + "-types-harness",
                prefix + "-types-runtime-session", prefix + "-types-turn",
                prefix + "-types-tool", prefix + "-types-digest",
                typedReference);
        assertTrue(first.findOrCreate(typedCandidate)
                .sameRequest(typedCandidate));
        JdbcToolExecutionRepository rereader =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord reread = rereader.findByIdempotencyKey(typesKey);
        assertTrue(reread.sameRequest(typedCandidate));
        List<?> list = (List<?>) reread.getReference().get("list");
        assertEquals(3, list.size());
        assertNull(list.get(1));
        Map<String, Object> changedReference = new LinkedHashMap<>(
                typedReference);
        changedReference.put("attempt", 2L);
        assertFalse(reread.sameRequest(ToolExecutionRecord.prepared(
                prefix + "-types-execution-2", typesKey,
                prefix + "-types-binding", 1, prefix + "-types-harness",
                prefix + "-types-runtime-session", prefix + "-types-turn",
                prefix + "-types-tool", prefix + "-types-digest",
                changedReference)));
        // Key sets, nulls, and list lengths count as well: an extra or a
        // renamed null-valued key, a value in place of null, or a longer
        // list makes a different request.
        // キー集合、null、リスト長も要求の同一性に含める。値が null のキーの追加や改名、null から別の値
        // への変更、リストの延長は別の要求となる。
        Map<String, Object> extraKey = new LinkedHashMap<>(typedReference);
        extraKey.put("extra", null);
        Map<String, Object> renamedKey = new LinkedHashMap<>(typedReference);
        renamedKey.remove("note");
        renamedKey.put("renamed", null);
        Map<String, Object> filledNull = new LinkedHashMap<>(typedReference);
        filledNull.put("note", "x");
        Map<String, Object> longerList = new LinkedHashMap<>(typedReference);
        longerList.put("list", Arrays.asList(1L, null, "x", "y"));
        Map<String, Map<String, Object>> reshapes = new LinkedHashMap<>();
        reshapes.put("extra key", extraKey);
        reshapes.put("renamed key", renamedKey);
        reshapes.put("filled null", filledNull);
        reshapes.put("longer list", longerList);
        for (Map.Entry<String, Map<String, Object>> reshaped
                : reshapes.entrySet()) {
            assertFalse(reread.sameRequest(ToolExecutionRecord.prepared(
                    prefix + "-types-execution-2", typesKey,
                    prefix + "-types-binding", 1, prefix + "-types-harness",
                    prefix + "-types-runtime-session",
                    prefix + "-types-turn", prefix + "-types-tool",
                    prefix + "-types-digest", reshaped.getValue())),
                    reshaped.getKey());
        }
        // 【補足】結果（result）JSON についても同様に、"$ref" を含む値、1E+400 のような double を超える数値、
        // 長い小数を含めて正確に往復することを確認する（読み戻せない 2049 桁は withResult の時点で拒否）。
        ToolExecutionRecord typedClaim = rereader.claimDispatch(
                typedCandidate.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        Map<String, Object> typedResult = new LinkedHashMap<>();
        typedResult.put("executionStatus", "success");
        typedResult.put("durationMs", 12L);
        typedResult.put("copied", Map.of("$ref", "$.executionStatus"));
        typedResult.put("external", Map.of("$ref",
                "./common.yaml#/components/schemas/Error"));
        typedResult.put("jsonLd", jsonLdReference);
        typedResult.put("untyped", untypedReference);
        typedResult.put("limit", new BigDecimal("1E+400"));
        typedResult.put("fraction",
                new BigDecimal("0." + "1".repeat(2048)));
        Map<String, Object> unreadableResult = new LinkedHashMap<>(
                typedResult);
        unreadableResult.put("fraction",
                new BigDecimal("0." + "1".repeat(2049)));
        assertThrows(IllegalArgumentException.class,
                () -> typedClaim.withResult(unreadableResult, 1, START));
        ToolExecutionRecord typedSettled = rereader.compareAndSet(typedClaim,
                typedClaim.withResult(typedResult, 1, START),
                prefix + "-dispatcher-a",
                typedClaim.getDispatchGeneration());
        assertEquals("success", typedSettled.getExecutionStatus());
        JdbcToolExecutionRepository restoredReader =
                new JdbcToolExecutionRepository(dataSource);
        ToolExecutionRecord typedRestored = restoredReader
                .findByExecutionCallId(typedCandidate.getExecutionCallId());
        assertTrue(BrokerValues.sameJsonMap(typedResult,
                typedRestored.getResult()));
        assertTrue(typedRestored.sameRequest(typedCandidate));

        // 【補足】配送の引き継ぎ（takeover）: PREPARED→DISPATCHING のまま（まだ実行開始前に）A のリースが切れた場合は、
        // B が配送権を取り直せて配送世代 2 になる（実行前なので再配送しても二重実行にならない）。
        // 以後、A の名義や世代 1 での更新・結果書き込みはすべて null（フェンシング）で、B の結果だけが確定する。
        String takeoverKey = prefix + "-takeover-idempotency";
        ToolExecutionRecord takeoverCreated = first.findOrCreate(execution(
                prefix + "-takeover-execution", takeoverKey,
                prefix + "-takeover-digest"));
        ToolExecutionRecord firstClaim = first.claimDispatch(
                takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id",
                takeoverCreated.getExecutionCallId());
        // A snapshot carrying the same (expired) lease as the stored row
        // passes sameDispatch, so only the live-lease fence rejects it.
        // 保存行と同じ失効済みリースを持つスナップショットは sameDispatch を通るので、拒否するのはリース
        // の有効性の検査だけである。
        ToolExecutionRecord expiredSnapshot = firstClaim.withDispatch(
                prefix + "-dispatcher-a",
                Instant.parse("2000-01-01T00:00:00Z"),
                firstClaim.getDispatchGeneration(),
                ToolExecutionRecord.State.DISPATCHING);
        assertNull(first.compareAndSet(expiredSnapshot,
                expiredSnapshot.withState(
                        ToolExecutionRecord.State.EXECUTING, false),
                prefix + "-dispatcher-a",
                expiredSnapshot.getDispatchGeneration()));
        ToolExecutionRecord secondClaim = second.claimDispatch(
                takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30));
        assertEquals(2, secondClaim.getDispatchGeneration());
        assertNull(first.renewDispatch(takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", firstClaim.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.renewDispatch(takeoverCreated.getExecutionCallId(),
                prefix + "-dispatcher-a",
                secondClaim.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        assertNull(first.compareAndSet(secondClaim,
                secondClaim.withResult(result("error"), 0, START),
                prefix + "-dispatcher-a",
                firstClaim.getDispatchGeneration()));
        ToolExecutionRecord takeoverSettled = second.compareAndSet(
                secondClaim,
                secondClaim.withResult(result("success"), 0, START),
                prefix + "-dispatcher-b",
                secondClaim.getDispatchGeneration());
        assertEquals("success", takeoverSettled.getExecutionStatus());

        // 【補足】EXECUTING の行: 同じ配送役 A が再度 claimDispatch しても記録は変わらない（版数・期限そのまま）、B は取得できない。
        // リース切れ後も B は取得できず、行は UNKNOWN（キャンセル要求なし）になる。A の古い記録からの結果書き込みは null で、
        // resolveUnknown でのみ確定できる。
        String executingKey = prefix + "-executing-idempotency";
        ToolExecutionRecord executingCreated = first.findOrCreate(execution(
                prefix + "-executing-execution", executingKey,
                prefix + "-executing-digest"));
        ToolExecutionRecord executingClaim = first.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30));
        ToolExecutionRecord rawExecuting = first.compareAndSet(
                executingClaim,
                executingClaim.withState(
                        ToolExecutionRecord.State.EXECUTING, false),
                prefix + "-dispatcher-a",
                executingClaim.getDispatchGeneration());
        ToolExecutionRecord liveExecuting = second.findByExecutionCallId(
                executingCreated.getExecutionCallId());
        ToolExecutionRecord executingReclaim = first.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(45));
        assertEquals(liveExecuting.getVersion(),
                executingReclaim.getVersion());
        assertEquals(liveExecuting.getDispatchLeaseUntil(),
                executingReclaim.getDispatchLeaseUntil());
        assertNull(second.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord stillExecuting = second.findByExecutionCallId(
                executingCreated.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.EXECUTING,
                stillExecuting.getState());
        assertEquals(liveExecuting.getVersion(),
                stillExecuting.getVersion());
        assertEquals(liveExecuting.getDispatchOwner(),
                stillExecuting.getDispatchOwner());
        assertEquals(liveExecuting.getDispatchLeaseUntil(),
                stillExecuting.getDispatchLeaseUntil());
        expire(dataSource, "ma_tool_execution",
                "dispatch_lease_until", "execution_call_id",
                executingCreated.getExecutionCallId());
        assertNull(second.claimDispatch(
                executingCreated.getExecutionCallId(),
                prefix + "-dispatcher-b", Duration.ofMinutes(30)));
        ToolExecutionRecord executingUnknown = second
                .findByExecutionCallId(
                        executingCreated.getExecutionCallId());
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                executingUnknown.getState());
        assertFalse(executingUnknown.isCancelRequested());
        assertNull(first.compareAndSet(rawExecuting,
                rawExecuting.withResult(result("error"), 1, START),
                prefix + "-dispatcher-a",
                rawExecuting.getDispatchGeneration()));
        ToolExecutionRecord executingResolved = second.resolveUnknown(
                executingUnknown, result("cancelled"), START);
        assertEquals("cancelled",
                executingResolved.getExecutionStatus());

        // 【補足】配送役自身が「結果不明」と報告した場合（withUnknown）の扱い。CAS で配送役や配送世代を書き換えることはできず、
        // UNKNOWN は通常の CAS では確定できない。キャンセル要求は UNKNOWN のまま意図だけ記録し、版数を上げる。
        String reportedKey = prefix + "-reported-idempotency";
        ToolExecutionRecord reported = first.findOrCreate(execution(
                prefix + "-reported-execution", reportedKey,
                prefix + "-reported-digest"));
        ToolExecutionRecord reportedClaim = first.claimDispatch(
                reported.getExecutionCallId(), prefix + "-dispatcher-a",
                Duration.ofMinutes(30));
        ToolExecutionRecord handedOver = reportedClaim.withDispatch(
                prefix + "-dispatcher-b",
                reportedClaim.getDispatchLeaseUntil(),
                reportedClaim.getDispatchGeneration(),
                reportedClaim.getState());
        // Only claimDispatch moves a claim; a compareAndSet replacement must
        // repeat it.
        // 操作権を移すのは claimDispatch だけである。compareAndSet による置換では同じ操作権を維持する。
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(reportedClaim, handedOver,
                        prefix + "-dispatcher-a",
                        reportedClaim.getDispatchGeneration()));
        ToolExecutionRecord nextGeneration = reportedClaim.withDispatch(
                prefix + "-dispatcher-a",
                reportedClaim.getDispatchLeaseUntil(),
                reportedClaim.getDispatchGeneration() + 1,
                reportedClaim.getState());
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(reportedClaim, nextGeneration,
                        prefix + "-dispatcher-a",
                        reportedClaim.getDispatchGeneration()));
        ToolExecutionRecord reportedUnknown = first.compareAndSet(
                reportedClaim, reportedClaim.withUnknown(),
                prefix + "-dispatcher-a",
                reportedClaim.getDispatchGeneration());
        // The claim is still live, yet only resolveUnknown settles UNKNOWN.
        // 操作権はまだ有効だが、UNKNOWN を確定できるのは resolveUnknown だけである。
        assertNull(first.compareAndSet(reportedUnknown,
                reportedUnknown.withResult(result("success"), 0, START),
                prefix + "-dispatcher-a",
                reportedUnknown.getDispatchGeneration()));
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                second.findByExecutionCallId(
                        reported.getExecutionCallId()).getState());
        // A cancel records the intent without settling UNKNOWN, and its
        // version bump invalidates a recovery snapshot taken before it.
        // キャンセルは UNKNOWN を確定せず意図だけを記録する。バージョンが上がるため、それ以前に取得した
        // 回復用スナップショットは無効になる。
        ToolExecutionRecord reportedCancel = first.requestCancel(
                reported.getExecutionCallId(), reportedUnknown.getVersion());
        assertEquals(ToolExecutionRecord.State.UNKNOWN,
                reportedCancel.getState());
        assertTrue(reportedCancel.isCancelRequested());
        assertEquals(reportedUnknown.getVersion() + 1,
                reportedCancel.getVersion());
        assertNull(second.resolveUnknown(reportedUnknown,
                result("cancelled"), START));
        assertEquals("cancelled", second.resolveUnknown(reportedCancel,
                result("cancelled"), START).getExecutionStatus());

        // 【補足】まだ配送されていない PREPARED の行をキャンセルすると、何も実行されていないことが確実なので
        // 即座に SETTLED（executionStatus="cancelled"）になり、稼働中ではなくなり、以後は配送できない。
        String preparedKey = prefix + "-prepared-idempotency";
        ToolExecutionRecord prepared = first.findOrCreate(execution(
                prefix + "-prepared-execution", preparedKey,
                prefix + "-prepared-digest"));
        assertTrue(first.hasActiveByRuntimeSession(
                prefix + "-prepared-runtime-session"));
        ToolExecutionRecord preparedCancelled = second.requestCancel(
                prepared.getExecutionCallId(), prepared.getVersion());
        assertEquals(ToolExecutionRecord.State.SETTLED,
                preparedCancelled.getState());
        assertEquals("cancelled", preparedCancelled.getExecutionStatus());
        assertFalse(second.hasActiveByRuntimeSession(
                prefix + "-prepared-runtime-session"));
        assertNull(second.claimDispatch(prepared.getExecutionCallId(),
                prefix + "-dispatcher-a", Duration.ofMinutes(30)));

        // 【補足】ランタイムプロトコル v3 の実行を PREPARED のままキャンセルした場合、結果は "not_started" になり、
        // 参照の runtimeProtocol / inputDigest が保持され、結果には値が null の "capture" キーが入ることを確認する。
        ToolExecutionRecord v3 = first.findOrCreate(ToolExecutionRecord.prepared(
                prefix + "-v3-execution", prefix + "-v3-idempotency", prefix + "-v3-binding", 1,
                prefix + "-v3-harness", prefix + "-v3-runtime", prefix + "-v3-turn", prefix + "-v3-call", "outer-digest",
                Map.of("sessionId", prefix + "-v3-runtime", "promptId", prefix + "-v3-turn", "callId", prefix + "-v3-call",
                        "runtimeProtocol", 3, "inputDigest", "b".repeat(64), "argsDigest", "outer-digest")));
        second.requestCancel(v3.getExecutionCallId(), v3.getVersion());
        ToolExecutionRecord v3Restored = reconstructed.findByExecutionCallId(v3.getExecutionCallId());
        assertEquals("not_started", v3Restored.getExecutionStatus());
        assertEquals(3, v3Restored.getReference().get("runtimeProtocol"));
        assertEquals("b".repeat(64), v3Restored.getReference().get("inputDigest"));
        assertTrue(v3Restored.getResult().containsKey("capture"));
        assertNull(v3Restored.getResult().get("capture"));

        // 【補足】キャンセル要求フラグは「張り付く（sticky）」: 一度立ったフラグを、フラグなしの記録に偽装して CAS で消すことはできない。
        String stickyKey = prefix + "-sticky-idempotency";
        ToolExecutionRecord sticky = first.findOrCreate(execution(
                prefix + "-sticky-execution", stickyKey,
                prefix + "-sticky-digest"));
        ToolExecutionRecord stickyClaim = first.claimDispatch(
                sticky.getExecutionCallId(), prefix + "-dispatcher-a",
                Duration.ofMinutes(30));
        ToolExecutionRecord stickyFlagged = first.requestCancel(
                sticky.getExecutionCallId(), stickyClaim.getVersion());
        assertTrue(stickyFlagged.isCancelRequested());
        ToolExecutionRecord stickyForged = stickyFlagged.withState(
                ToolExecutionRecord.State.DISPATCHING, false);
        assertThrows(IllegalArgumentException.class,
                () -> first.compareAndSet(stickyForged, stickyForged,
                        prefix + "-dispatcher-a",
                        stickyForged.getDispatchGeneration()));

        // Forge a session-identity near-match: the full-id comparison must
        // still exclude a row whose stored session differs from the queried
        // one, even by a trailing space.
        // セッションの識別情報がほぼ一致するケースを用意する。保存済みのセッションと検索時の指定が末尾の
        // 空白1文字でも異なれば、ID 全体の比較によりその行を除外する必要がある。
        tamper(dataSource, "runtime_session_id", "execution_call_id",
                sticky.getExecutionCallId(),
                prefix + "-collision-runtime-session ");
        assertFalse(first.hasActiveByRuntimeSession(
                prefix + "-collision-runtime-session"));
    }

    // 【補足】配送権のフェンシング（古い所有者・古い世代の書き込みを確実に拒否する仕組み）の契約。
    // 並行競争での一意な取得、同じ所有者 ID がリース切れ後に取り直した場合のゾンビ書き込み拒否などを確認する。
    private static void verifyExecutionFences(DataSource dataSource,
            String prefix) throws Exception {
        JdbcToolExecutionRepository first =
                new JdbcToolExecutionRepository(dataSource);
        JdbcToolExecutionRepository second =
                new JdbcToolExecutionRepository(dataSource);
        String owner = prefix + "-dispatcher-a";

        // Dispatchers racing through two instances: the row lock lets exactly
        // one of them claim a fresh execution. A missing row lock only shows up
        // when two claims interleave, so the race is repeated; with few CPUs
        // a single round rarely interleaves.
        // 2 つのインスタンスを通じて配送役同士が競合する。行ロックにより、新しい実行の操作権を取得できるのは
        // ちょうど 1 つだけになる。行ロックの欠落は 2 つの取得処理が交互に進んだときにしか表れないため、
        // 競合を繰り返す。CPU 数が少ないと、1 回だけでは交互に進むことはまれである。
        // 【補足】40 ラウンド × 32 並列で claimDispatch し、各ラウンドで成功（非 null）が 1 件だけであることを確認する。
        for (int round = 0; round < 40; round++) {
            String raced = first.findOrCreate(execution(
                    prefix + "-race-execution-" + round,
                    prefix + "-race-" + round + "-idempotency",
                    prefix + "-race-digest")).getExecutionCallId();
            List<ToolExecutionRecord> claims = invokeConcurrently(32,
                    index -> (index % 2 == 0 ? first : second).claimDispatch(
                            raced, prefix + "-racer-" + index,
                            Duration.ofMinutes(30)));
            assertEquals(1, claims.stream().filter(Objects::nonNull)
                    .count(), "round " + round);
        }

        // The same owner id re-claims after its lease lapsed; a writer still
        // holding generation 1 is refused even after re-reading the row.
        // 同じ所有者 ID がリース失効後に操作権を取り直す。世代 1 を持ったままの書き込み元は、
        // 行を読み直しても拒否される。
        // 【補足】「ゾンビ」＝リースが切れたことに気付かず動き続けている古い配送役。所有者 ID が同じでも、
        // 配送世代（1 → 2）で区別するので、世代 1 のつもりで書き込む古い処理は拒否される。所有者 ID だけで判定すると、
        // 同じプロセスの古いスレッドと新しいスレッドを区別できない。
        String zombie = first.findOrCreate(execution(
                prefix + "-zombie-execution", prefix + "-zombie-idempotency",
                prefix + "-zombie-digest")).getExecutionCallId();
        ToolExecutionRecord generationOne = first.claimDispatch(zombie, owner,
                Duration.ofMinutes(30));
        expire(dataSource, "ma_tool_execution", "dispatch_lease_until",
                "execution_call_id", zombie);
        assertNull(first.renewDispatch(zombie, owner,
                generationOne.getDispatchGeneration(),
                Duration.ofMinutes(30)));
        ToolExecutionRecord generationTwo = second.claimDispatch(zombie,
                owner, Duration.ofMinutes(30));
        assertEquals(2, generationTwo.getDispatchGeneration());
        ToolExecutionRecord fresh = first.findByExecutionCallId(zombie);
        assertNull(first.compareAndSet(fresh,
                fresh.withState(ToolExecutionRecord.State.EXECUTING, false),
                owner, generationOne.getDispatchGeneration()));

        // A settled result is final, also for the owner that wrote it.
        // 確定した結果は書き込んだ所有者自身にとっても最終結果である。
        // 【補足】確定後は、結果の上書き・キャンセル要求・リース更新・resolveUnknown のすべてが null（何も変わらない）。
        ToolExecutionRecord settled = second.compareAndSet(generationTwo,
                generationTwo.withResult(result("success"), 0, START), owner,
                2);
        assertEquals(generationTwo.getVersion() + 1,
                first.findByExecutionCallId(zombie).getVersion());
        assertNull(second.compareAndSet(settled,
                settled.withResult(result("error"), 0, START), owner, 2));
        assertNull(second.requestCancel(zombie, settled.getVersion()));
        assertNull(second.renewDispatch(zombie, owner, 2,
                Duration.ofMinutes(30)));
        assertNull(second.resolveUnknown(first.findByExecutionCallId(zombie),
                result("cancelled"), START));

        // An owner that parks its own call in UNKNOWN keeps the claim, yet
        // only resolveUnknown at the current version leaves that state.
        // 所有者が自分の呼び出しを UNKNOWN で保留しても操作権は維持する。ただしその状態から抜けるには、
        // 現在のバージョンで resolveUnknown を実行する必要がある。
        // 【補足】キャンセル要求を 2 回出しても 2 回目は版数を変えない（冪等）ことも、ここで確認している。
        String parked = first.findOrCreate(execution(
                prefix + "-parked-execution", prefix + "-parked-idempotency",
                prefix + "-parked-digest")).getExecutionCallId();
        ToolExecutionRecord parkedClaim = first.claimDispatch(parked, owner,
                Duration.ofMinutes(30));
        ToolExecutionRecord requested = first.requestCancel(parked,
                parkedClaim.getVersion());
        assertEquals(requested.getVersion(),
                first.requestCancel(parked, requested.getVersion())
                        .getVersion());
        ToolExecutionRecord unknown = first.compareAndSet(requested,
                requested.withUnknown(), owner, 1);
        // Unlike the reported execution in verifyExecution, this UNKNOWN
        // record carries a cancellation request; its owner still cannot
        // settle it.
        // verifyExecution で報告された実行と異なり、この UNKNOWN 記録にはキャンセル要求が含まれる。
        // それでも所有者が結果を確定することはできない。
        assertNull(first.compareAndSet(unknown,
                unknown.withResult(result("success"), 0, START), owner, 1));
        assertNull(first.renewDispatch(parked, owner, 1,
                Duration.ofMinutes(30)));
        assertNull(second.resolveUnknown(
                unknown.withVersion(unknown.getVersion() - 1),
                result("cancelled"), START));
        assertEquals("cancelled", second.resolveUnknown(unknown,
                result("cancelled"), START).getExecutionStatus());

        // Only a fresh PREPARED candidate is inserted, and an executionCallId
        // that belongs to another request is refused loudly.
        // 新規の PREPARED 候補だけを挿入する。別の要求に属する executionCallId は明示的なエラーで拒否
        // する。
        // 【補足】拒否されるのは: 既存の実行 ID を別の冪等性キーで使い回す、版数が新規作成時の値でない、状態が PREPARED でない、
        // 結果を持っている、配送役が付いている、のいずれかの「新規でない」候補。
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(zombie,
                        prefix + "-reused-idempotency",
                        prefix + "-reused-digest")));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-versioned-execution",
                        prefix + "-versioned-idempotency",
                        prefix + "-versioned-digest").withVersion(1)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-stated-execution",
                        prefix + "-stated-idempotency",
                        prefix + "-stated-digest").withState(
                                ToolExecutionRecord.State.EXECUTING, false)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-sequenced-execution",
                        prefix + "-sequenced-idempotency",
                        prefix + "-sequenced-digest")
                        .withResult(result("success"), 1, START)
                        .withState(ToolExecutionRecord.State.PREPARED,
                                false)));
        assertThrows(IllegalArgumentException.class,
                () -> first.findOrCreate(execution(
                        prefix + "-claimed-execution",
                        prefix + "-claimed-idempotency",
                        prefix + "-claimed-digest").withDispatch(owner, START,
                                1, ToolExecutionRecord.State.PREPARED)));
    }

    // 【補足】偽装した記録（スナップショット）による更新を拒否する契約。版数・所有者・世代を合わせていても、
    // 要求内容（digest）・参照・冪等性キー・バインディング・ランタイム世代・Harness・リース期限のどれかが
    // DB と食い違う記録での CAS は null になる。また DB の値を直接改ざんした行を読み出さないことも確認する。
    private static void verifyExecutionForgeries(DataSource dataSource,
            String prefix) throws Exception {
        JdbcToolExecutionRepository repository =
                new JdbcToolExecutionRepository(dataSource);
        String owner = prefix + "-dispatcher-a";
        String key = prefix + "-forged-idempotency";
        String id = repository.findOrCreate(execution(
                prefix + "-forged-execution", key, prefix + "-forged-digest"))
                .getExecutionCallId();
        ToolExecutionRecord claim = repository.claimDispatch(id, owner,
                Duration.ofMinutes(30));
        long generation = claim.getDispatchGeneration();

        // A snapshot at the stored version, owner, and generation must also
        // match the stored identity, reference, and lease.
        // 保存済みのバージョン、所有者、世代と一致するスナップショットでも、さらに識別情報、参照、
        // リースの一致が必要である。
        // 【補足】forgeries の各要素は「1 項目だけ DB と違う偽装記録」。どれを期待値にして CAS しても null になることを確認する。
        ToolExecutionRecord otherDigest = execution(id, key,
                prefix + "-other-digest").withDispatch(owner,
                        claim.getDispatchLeaseUntil(), generation,
                        claim.getState()).withVersion(claim.getVersion());
        Map<String, Object> extraReference = new LinkedHashMap<>(
                claim.getReference());
        extraReference.put("extra", null);
        ToolExecutionRecord otherReference = ToolExecutionRecord.prepared(id,
                key, claim.getBindingId(), claim.getRuntimeGeneration(),
                claim.getHarnessSessionId(),
                claim.getRuntimeSessionId(), claim.getTurnId(),
                claim.getToolCallId(), claim.getRequestDigest(),
                extraReference).withDispatch(owner,
                        claim.getDispatchLeaseUntil(), generation,
                        claim.getState()).withVersion(claim.getVersion());
        ToolExecutionRecord longerLease = claim.withDispatch(owner,
                claim.getDispatchLeaseUntil().plus(Duration.ofDays(1)),
                generation, claim.getState());
        Map<String, ToolExecutionRecord> forgeries = new LinkedHashMap<>();
        forgeries.put("digest", otherDigest);
        forgeries.put("reference", otherReference);
        forgeries.put("key", withIdentity(claim, prefix + "-other-key",
                claim.getBindingId(), claim.getRuntimeGeneration(),
                claim.getHarnessSessionId()));
        forgeries.put("binding", withIdentity(claim, key,
                prefix + "-other-binding", claim.getRuntimeGeneration(),
                claim.getHarnessSessionId()));
        forgeries.put("runtime generation", withIdentity(claim, key,
                claim.getBindingId(), claim.getRuntimeGeneration() + 1,
                claim.getHarnessSessionId()));
        forgeries.put("harness", withIdentity(claim, key,
                claim.getBindingId(), claim.getRuntimeGeneration(),
                prefix + "-other-harness"));
        forgeries.put("lease", longerLease);
        for (Map.Entry<String, ToolExecutionRecord> forged
                : forgeries.entrySet()) {
            assertNull(repository.compareAndSet(forged.getValue(),
                    forged.getValue().withState(
                            ToolExecutionRecord.State.EXECUTING, false),
                    owner, generation), forged.getKey());
        }

        // A replacement keeps the snapshot's identity, claim, and version,
        // and its result sequence never moves backwards.
        // 置換後もスナップショットの識別情報、操作権、バージョンを保ち、結果のシーケンスを後戻りさせ
        // ない。
        // 【補足】こちらは「更新後の値」側の検査で、識別情報やリースの変更、版数の手動変更、結果シーケンスの後退を
        // 含む置換は（競合ではなく呼び出しの誤りとして）IllegalArgumentException になる。
        // 最後に、識別情報の違う記録での resolveUnknown も null になることを確認する。
        ToolExecutionRecord executing = claim.withState(
                ToolExecutionRecord.State.EXECUTING, false);
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, otherDigest.withState(
                        ToolExecutionRecord.State.EXECUTING, false), owner,
                        generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, longerLease.withState(
                        ToolExecutionRecord.State.EXECUTING, false), owner,
                        generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim, executing.withVersion(
                        claim.getVersion() + 1), owner, generation));
        assertThrows(IllegalArgumentException.class,
                () -> repository.compareAndSet(claim.withResult(
                        result("success"), 1, START), executing, owner,
                        generation));

        ToolExecutionRecord unknown = repository.compareAndSet(claim,
                claim.withUnknown(), owner, generation);
        assertNull(repository.resolveUnknown(execution(id, key,
                prefix + "-other-digest").withVersion(unknown.getVersion()),
                result("cancelled"), START));

        // H2 compares trailing spaces exactly, but MySQL's utf8mb4_bin is
        // PAD SPACE. A folded SQL match must trip the Java identity guard;
        // an exact database miss returns null. Neither path returns the
        // tampered row.
        // H2 は末尾空白を区別するが、MySQL の utf8mb4_bin は PAD SPACE である。SQL で同じとみなされた別
        // の表記は Java の識別情報検査で拒否し、データベースで完全に不一致なら null を返す。
        // どちらの経路も改変された行は返さない。
        // 【補足】冪等性キーや実行 ID の末尾に空白を足す改ざんをし、H2 なら検索結果が null、MySQL など PAD SPACE の DB なら
        // SQL では一致してしまうが Java 側の完全一致検査が「ハッシュ衝突」として IllegalStateException を投げることを確認する。
        boolean padSpace;
        try (Connection connection = dataSource.getConnection()) {
            padSpace = !"H2".equals(connection.getMetaData().getDatabaseProductName());
        }
        String keyedKey = prefix + "-keyed-idempotency";
        repository.findOrCreate(execution(
                prefix + "-keyed-execution", keyedKey,
                prefix + "-keyed-digest"));
        tamper(dataSource, "idempotency_key", "execution_call_id",
                prefix + "-keyed-execution", keyedKey + " ");
        if (padSpace) {
            assertEquals("Tool idempotency hash collision",
                    assertThrows(IllegalStateException.class,
                            () -> repository.findByIdempotencyKey(keyedKey))
                            .getMessage());
        } else {
            assertNull(repository.findByIdempotencyKey(keyedKey));
        }
        String indexedId = prefix + "-indexed-execution";
        repository.findOrCreate(execution(
                indexedId,
                prefix + "-indexed-idempotency",
                prefix + "-indexed-digest"));
        tamper(dataSource, "execution_call_id", "execution_call_id",
                indexedId, indexedId + " ");
        if (padSpace) {
            assertEquals("Tool execution-call hash collision",
                    assertThrows(IllegalStateException.class,
                            () -> repository.findByExecutionCallId(indexedId))
                            .getMessage());
        } else {
            assertNull(repository.findByExecutionCallId(indexedId));
        }
        // The runtime-session tamper must stay admissible (no trailing space):
        // reading the record validates it before the reference guard runs. A
        // valid identity that disagrees with the reference still trips the
        // guard, and the raw exact lookup now finds the active row under it.
        // runtime-session の改ざん値は（末尾空白を含まない）受理可能な値のままにしておく必要がある。
        // 記録の読み込みでは参照の検査より前に値の妥当性を検証するためである。参照と食い違う正当な識別情報は
        // それでも検査に引っかかり、生の値での完全一致検索では、改ざん後の値の下で有効な行が見つかる。
        // 【補足】つまり findByExecutionCallId は「列の runtime_session_id と参照 JSON の sessionId の不一致」を検出して拒否し、
        // hasActiveByRuntimeSession は列の値だけで検索するので改ざん後の Session ID で稼働中の行が見つかる。
        tamper(dataSource, "runtime_session_id", "execution_call_id", id,
                prefix + "-other-session");
        assertEquals("reference identity does not match execution identity",
                assertThrows(IllegalArgumentException.class,
                        () -> repository.findByExecutionCallId(id))
                        .getMessage());
        assertTrue(repository.hasActiveByRuntimeSession(
                prefix + "-other-session"));
    }

    // 【補足】PREPARED のツール実行候補を作る。冪等性キー "<接頭辞>-idempotency" から接頭辞を取り出し、
    // バインディング・Harness・Session・ターン・ツール呼び出しの ID をその接頭辞から機械的に作る。
    private static ToolExecutionRecord execution(String executionCallId,
            String idempotencyKey, String digest) {
        String prefix = idempotencyKey.substring(0,
                idempotencyKey.length() - "-idempotency".length());
        return ToolExecutionRecord.prepared(executionCallId, idempotencyKey,
                prefix + "-binding", 1, prefix + "-harness",
                prefix + "-runtime-session", prefix + "-turn",
                prefix + "-tool", digest,
                Map.of("sessionId", prefix + "-runtime-session",
                        "promptId", prefix + "-turn", "callId",
                        prefix + "-tool", "argsDigest", digest));
    }

    private static Map<String, Object> result(String status) {
        return Map.of("executionStatus", status, "output",
                List.of("durable", "result"));
    }

    // 【補足】指定行のリース期限列を 2000 年に書き換え、リースを強制的に期限切れにする（時間経過を待たずに失効を再現する）。
    private static void expire(DataSource dataSource, String table,
            String leaseColumn, String idColumn, String id)
            throws SQLException {
        String sql = "UPDATE " + table + " SET " + leaseColumn
                + " = ? WHERE " + idColumn + " = ?";
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        sql)) {
            JdbcRepositorySupport.setInstant(statement, 1,
                    Instant.parse("2000-01-01T00:00:00Z"));
            statement.setString(2, id);
            assertEquals(1, statement.executeUpdate());
        }
    }

    // 【補足】ma_tool_execution の 1 行の任意の列を SQL で直接書き換える（DB 上の改ざん・破損を再現する）。
    private static void tamper(DataSource dataSource, String column,
            String selectorColumn, String selectorValue, String value) throws SQLException {
        try (Connection connection = dataSource.getConnection();
                PreparedStatement statement = connection.prepareStatement(
                        "UPDATE ma_tool_execution SET " + column
                                + " = ? WHERE " + selectorColumn + " = ?")) {
            statement.setString(1, value);
            statement.setString(2, selectorValue);
            assertEquals(1, statement.executeUpdate());
        }
    }

    // 【補足】operation を count 回、8 スレッドのプールで並行実行し、結果を index 順のリストで返す。
    // invokeAll は全タスクの完了を待つ。いずれかが例外なら future.get() が ExecutionException を投げてテストが失敗する。
    private static <T> List<T> invokeConcurrently(int count,
            IndexedOperation<T> operation) throws Exception {
        ExecutorService executor = Executors.newFixedThreadPool(8);
        try {
            List<Callable<T>> operations = new ArrayList<>();
            for (int index = 0; index < count; index++) {
                int current = index;
                operations.add(() -> operation.run(current));
            }
            List<Future<T>> futures = executor.invokeAll(operations);
            List<T> results = new ArrayList<>();
            for (Future<T> future : futures) {
                results.add(future.get());
            }
            return results;
        } finally {
            executor.shutdownNow();
        }
    }

    // 【補足】番号を受け取って値を返し、検査例外も投げられる関数型インターフェース（java.util.function.IntFunction は例外を投げられないため）。
    @FunctionalInterface
    private interface IndexedOperation<T> {
        public T run(int index) throws Exception;
    }
}
