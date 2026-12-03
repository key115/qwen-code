package com.alibaba.qwen.code.runtimebroker.provisioning.external;

import com.alibaba.qwen.code.runtimebroker.JsonCodec;
import com.alibaba.qwen.code.runtimebroker.ManagedExtensionExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.protocol.ExternalRuntimeKinds;
import com.alibaba.qwen.code.runtimebroker.protocol.ManagedContextProtocol;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.spi.ExternalStorageRegistry;
import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Component test for the {@code external-workspace} provisioning prerequisite
 * (#15512 step 3a).
 *
 * <p>Contract: a worker is placed only on a <em>persisted, tenant-bound</em>
 * registration; the Broker mints the shipped {@code managed-context/1} boot plus
 * the already-admitted {@code storage} member; identity, handle and recovery stay
 * bound to that registration; every disagreement fails closed with a permanent
 * code. The saved-binding drain primitive does not advertise blanket close
 * support or admit Hosted Sessions.
 *
 * external-workspace のプロビジョニング前提条件のコンポーネントテスト（#15512、手順 3a）。
 * 契約では、永続化済みでテナントにひも付いた登録にのみワーカーを配置する。Broker は現行の
 * managed-context/1 起動文書に受付済みの storage メンバーを加えて生成する。識別情報、ハンドル、
 * 回復経路はその登録に対応し続け、不一致はすべて恒久的なコードで安全側に倒して拒否する。
 * 保存済みバインディングのドレイン操作は、無条件のクローズ対応を表明せず、Hosted セッションも
 * 受け付けない。
 *
 * 【補足】このファイルの役割: ExternalWorkspaceProvisioner（runtime-external/.../ExternalWorkspaceProvisioner.java）の
 * テスト。ExternalRuntimeProvisioner（external-scratch）を継承し、「登録済みの外部ストレージ
 * （ExternalStorageRegistry に永続化された Workspace の実体）」をマウントしたワーカーを外部プロバイダーに
 * 作らせる種別 external-workspace を担う。
 * 検証の観点:
 * 1. 受付条件: 能力ダイジェスト・storageId・登録の有無・プロバイダー・マウントルートが合わなければ、
 *    プロバイダーを呼ぶ前に恒久的なエラーコードで拒否する（client.provisions が空のまま）
 * 2. 起動文書（boot）: managed-context/1 の項目に storage メンバーを加えた 17 項目になる
 * 3. 復旧（reconcile / reattach）: 登録リビジョンや storage 証拠（evidence）が食い違えば CONFLICT
 * 4. drain（保存済み binding の排出・停止）: 証明（proof）を厳密に検証する
 * 外部プロバイダーは下部の RecordingClient（呼び出しを記録するフェイク）で、ワーカーの attest/drain 応答は
 * テスト内で立てる HttpServer で代用する。
 */
class ExternalWorkspaceProvisionerTest {
    // 【補足】テスト全体で使う固定値。ALIAS は利用者から見た Workspace 名（storageId）、
    // PHYSICAL はプロバイダー側の実体キー、MOUNT はワーカー内でストレージをマウントするパス。
    private static final String TENANT = "tenant-a";
    private static final String ALIAS = "workspace-a";
    private static final String PROVIDER = "provider-a";
    private static final String PHYSICAL = "physical-a";
    private static final String ALIAS_PATH = "/external/workspace-a";
    private static final String MOUNT = "/workspace/storage";
    private static final String CAPABILITY = WorkspaceExecutionProfile.CAPABILITY_DIGEST;

    private final RecordingClient client = new RecordingClient();
    private ExternalWorkspaceProvisioner provisioner;

    // 【補足】@AfterEach は各テスト後に実行される（JUnit 5）。内部のスレッドプールを確実に止める。
    @AfterEach
    void close() {
        if (provisioner != null) {
            provisioner.close();
        }
    }

    // 【補足】レジストリ（ExternalStorageRegistry）をラムダで差し替え、どのテナント・エイリアスで引いても
    // 引数の登録（null なら「未登録」）を返すプロビジョナーを作る。ExternalStorageRegistry は
    // 抽象メソッドが 1 つの関数型インターフェースなので、ラムダで実装できる。
    private ExternalWorkspaceProvisioner provisioner(
            ExternalStorageRegistry.RegisteredExternalStorage registration) {
        ExternalStorageRegistry registry = (tenant, alias) -> Optional.ofNullable(registration);
        provisioner = new ExternalWorkspaceProvisioner(client, registry, PROVIDER, Duration.ofSeconds(5));
        return provisioner;
    }

    // 【補足】登録レコードを作る。引数はプロバイダー ID・登録リビジョン（更新ごとに増える版番号）・マウントルート。
    private static ExternalStorageRegistry.RegisteredExternalStorage registration(
            String provider, long revision, String mountRoot) {
        return new ExternalStorageRegistry.RegisteredExternalStorage(provider, PHYSICAL,
                revision, ALIAS, ALIAS_PATH, mountRoot);
    }

    // 【補足】Session 分離（isolationClass=session）のスコープ。能力ダイジェストだけ差し替えられる。
    private static RuntimeScope scope(String capability) {
        return new RuntimeScope(TENANT, ALIAS, "1", MOUNT, capability, "session");
    }

    // 【補足】正常系の要求: Workspace 用能力ダイジェスト + external-workspace 種別 + storageId=ALIAS。
    private static RuntimeProvisionRequest request() {
        return new RuntimeProvisionRequest(scope(CAPABILITY), "isolation-a",
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, ALIAS);
    }

    private static RuntimeProvisionSeed seed(String name) {
        return new RuntimeProvisionSeed(name, "runtime-a", "incarnation-a",
                "lease-" + name, 1, "token-" + name);
    }

    // 【補足】非同期結果を最大 20 秒待つ（ハングしたテストが永遠に止まらないようにするため）。
    private static <T> T join(CompletionStage<T> stage) throws Exception {
        return stage.toCompletableFuture().get(20, TimeUnit.SECONDS);
    }

    // 【補足】非同期処理が失敗することを確認し、原因の RuntimeBrokerException を取り出して返す。
    // get() は失敗を ExecutionException で包むので、getCause() で中身を取り出す。
    private static RuntimeBrokerException failure(CompletionStage<?> stage) {
        ExecutionException failure = org.junit.jupiter.api.Assertions.assertThrows(
                ExecutionException.class, () -> stage.toCompletableFuture().get(20, TimeUnit.SECONDS));
        assertTrue(failure.getCause() instanceof RuntimeBrokerException, String.valueOf(failure.getCause()));
        return (RuntimeBrokerException) failure.getCause();
    }

    /** Places the worker for one test and returns its handle and lease. （テスト一件のためにワーカーを配置し、ハンドルとリースを返す。） */
    private Placement place(ExternalWorkspaceProvisioner subject, String name) throws Exception {
        RuntimeProvisionRequest request = request();
        return place(subject, name, request);
    }

    /** The resident (workspace-isolated) request shape reattachment serves. （再アタッチが扱う常駐（Workspace 分離）要求の形式。） */
    private static RuntimeProvisionRequest residentRequest() {
        return new RuntimeProvisionRequest(new RuntimeScope(TENANT, ALIAS, "1", MOUNT,
                CAPABILITY, "workspace"), null,
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, ALIAS);
    }

    // 【補足】配置の正常手順: ensureResource でハンドル作成 → フェイクのプロバイダー応答を「同じハンドル・RUNNING」に
    // 設定 → provision で lease を得る。結果を Placement（record: Java 16+ の不変データクラス）にまとめて返す。
    private Placement place(ExternalWorkspaceProvisioner subject, String name,
            RuntimeProvisionRequest request) throws Exception {
        RuntimeProvisionSeed seed = seed(name);
        RuntimeResourceHandle handle = join(subject.ensureResource(request, seed, null));
        client.provisionResponse = Map.of("protocolVersion", 1,
                "handle", handle.getValue().get("provider"), "endpoint", RecordingClient.ENDPOINT);
        client.observeState = "RUNNING";
        RuntimeLease lease = join(subject.provision(request, seed));
        return new Placement(request, seed, handle, lease);
    }

    private record Placement(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lease) {
    }

    @Test
    void aScopeWithoutTheWorkspaceDigestKeepsTheScratchShapedRequest() {
        // Delegating keeps the base request shape for non-Workspace scopes; the
        // profile then fails closed instead of inventing a storage binding.
        // 委譲処理は Workspace 以外のスコープについて元の要求形式を維持する。その後プロファイルは、
        // 存在しないストレージの関連付けを作らず安全側に倒して拒否する。
        // 【補足】Workspace 以外の能力ダイジェスト（任意値・Linux 拡張用・Developer 拡張用）で要求を作ると、
        // managed context にならず、ensureResource で external_workspace_storage_required（恒久的）になる。
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        for (String capability : List.of("sha256:" + "c".repeat(64),
                ManagedExtensionExecutionProfile.LINUX_CAPABILITY_DIGEST,
                ManagedExtensionExecutionProfile.DEVELOPER_CAPABILITY_DIGEST)) {
            RuntimeProvisionRequest plain = subject.createRequest(scope(capability), "isolation-a");
            assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, plain.getProvisionerKind());
            assertFalse(plain.isManagedContext(), capability);
            RuntimeBrokerException refused = failure(
                    subject.ensureResource(plain, seed("plain-scope"), null));
            assertEquals("external_workspace_storage_required", refused.getCode());
            assertFalse(refused.isRetryable());
        }
        assertTrue(client.provisions.isEmpty());
    }

    // 【補足】レジストリ（DB）の読み取り自体が失敗したら「未登録」と区別し、再試行可能な
    // runtime_external_unavailable にすることを確認する。恒久的失敗にすると一時的な DB 障害で配置が永久に諦められてしまう。
    @Test
    void registryReadFailuresStayRetryable() {
        provisioner = new ExternalWorkspaceProvisioner(client, (tenant, alias) -> {
            throw new IllegalStateException("database is down");
        }, PROVIDER, Duration.ofSeconds(5));
        RuntimeBrokerException refused = failure(provisioner.ensureResource(request(), seed("down"), null));
        assertEquals("runtime_external_unavailable", refused.getCode());
        assertTrue(refused.isRetryable(), "an unreadable registry must not bury the placement");
        assertTrue(client.provisions.isEmpty());
    }

    // 【補足】Workspace 用能力ダイジェストのスコープから createRequest すると、スコープの Workspace ID（ALIAS）が
    // storageId として選ばれ、managed context の要求になることを確認する。
    @Test
    void theSelectedAliasMakesTheRequestManagedContext() {
        RuntimeProvisionRequest request = provisioner(null).createRequest(scope(CAPABILITY), "isolation-a");
        assertEquals(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, request.getProvisionerKind());
        assertTrue(request.isManagedContext());
        assertEquals(ALIAS, request.getStorageId());
    }

    // 【補足】Workspace 用の別の能力ダイジェスト（MEASURED_CAPABILITY_DIGEST: 計測付きプロファイル）でも、
    // storage の紐付けが維持され、boot 文書にその能力ダイジェストと登録済み storage 情報（リビジョン 3）が入ることを確認する。
    @Test
    void measuredWorkspaceScopeKeepsItsRegisteredStorageBindingAndBootCapability() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 3, MOUNT));
        RuntimeScope scope = scope(WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST);
        RuntimeProvisionRequest request = subject.createRequest(scope, "isolation-measured");
        assertTrue(request.isManagedContext());
        assertEquals(ALIAS, request.getStorageId());
        assertEquals(scope, request.getScope());
        RuntimeProvisionSeed seed = seed("measured-boot");
        RuntimeResourceHandle handle = join(subject.ensureResource(request, seed, null));
        client.provisionResponse = Map.of("protocolVersion", 1,
                "handle", handle.getValue().get("provider"), "endpoint", RecordingClient.ENDPOINT);
        client.observeState = "RUNNING";
        RuntimeLease lease = join(subject.provision(request, seed));

        Map<String, Object> boot = client.boot();
        assertEquals("managed-context/1", boot.get("managedContext"));
        assertEquals(WorkspaceExecutionProfile.MEASURED_CAPABILITY_DIGEST, boot.get("capabilityDigest"));
        assertEquals(ALIAS, boot.get("storageId"));
        assertEquals(MOUNT, boot.get("mountRoot"));
        assertEquals("session", boot.get("isolationClass"));
        assertEquals(Map.of("kind", "external", "physicalKey", PHYSICAL,
                "aliasPath", ALIAS_PATH, "mountRoot", MOUNT,
                "registrationRevision", 3L), boot.get("storage"));
        assertEquals(seed.getToken(), lease.getToken());
        assertTrue(subject.isUsable(lease));
        assertEquals(1, client.provisions.size());
    }

    @Test
    void aRequestWithoutAStorageBindingIsRefused() {
        // A harness-Session caller that resolved no storage must not have a
        // storage-bound placement invented for it.
        // ストレージを解決できなかった Harness セッションの呼び出し元に対し、ストレージにひも付いた配置
        // を作り出してはならない。
        // 【補足】storageId 引数なしのコンストラクタで作った要求は、登録があっても拒否される。
        RuntimeProvisionRequest plain = new RuntimeProvisionRequest(scope(CAPABILITY),
                "isolation-a", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE);
        RuntimeBrokerException refused = failure(
                provisioner(registration(PROVIDER, 1, MOUNT)).ensureResource(plain, seed("plain"), null));
        assertEquals("external_workspace_storage_required", refused.getCode());
        assertFalse(refused.isRetryable());
        assertTrue(client.provisions.isEmpty());
    }

    // 【補足】以下 4 つは受付時の不一致テスト。いずれもプロバイダーを呼ばずに恒久的コードで拒否する。
    // - 登録なし → external_storage_registration_not_found
    // - 別プロバイダーの登録 / 別マウントルートの登録 / Workspace 以外の能力ダイジェスト
    //   → external_storage_registration_mismatch
    @Test
    void aMissingRegistrationFailsClosedWithoutCallingTheProvider() {
        ExternalStorageRegistry empty = (tenant, alias) -> Optional.empty();
        provisioner = new ExternalWorkspaceProvisioner(client, empty, PROVIDER, Duration.ofSeconds(5));
        RuntimeBrokerException refused = failure(provisioner.ensureResource(request(), seed("missing"), null));
        assertEquals("external_storage_registration_not_found", refused.getCode());
        assertFalse(refused.isRetryable());
        assertTrue(client.provisions.isEmpty());
    }

    @Test
    void aRegistrationForAnotherProviderIsRefused() {
        RuntimeBrokerException refused = failure(provisioner(
                registration("provider-other", 1, MOUNT)).ensureResource(request(), seed("provider"), null));
        assertEquals("external_storage_registration_mismatch", refused.getCode());
        assertFalse(refused.isRetryable());
        assertTrue(client.provisions.isEmpty());
    }

    @Test
    void aRegistrationForAnotherMountRootIsRefused() {
        RuntimeBrokerException refused = failure(provisioner(
                registration(PROVIDER, 1, "/workspace/other")).ensureResource(request(), seed("mount"), null));
        assertEquals("external_storage_registration_mismatch", refused.getCode());
        assertTrue(client.provisions.isEmpty());
    }

    @Test
    void aCapabilityDigestTheWorkerRefusesIsRefusedHere() {
        String notWorkspace = "sha256:" + "b".repeat(64);
        RuntimeProvisionRequest request = new RuntimeProvisionRequest(scope(notWorkspace),
                "isolation-a", com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE, ALIAS);
        RuntimeBrokerException refused = failure(
                provisioner(registration(PROVIDER, 1, MOUNT)).ensureResource(request, seed("cap"), null));
        assertEquals("external_storage_registration_mismatch", refused.getCode());
        assertTrue(client.provisions.isEmpty());
    }

    // 【補足】provision 時にプロバイダーへ送る boot 文書と本文を詳細に検証する。
    // - boot は managed-context/1 の 16 項目 + storage の計 17 項目（項目が増減すると Worker 側の検証が壊れる）
    // - storage にはプロバイダー側の実体キー・エイリアスパス・マウントルート・登録リビジョンが入る
    // - identity（識別情報）はダイジェストであり、トークンや physicalKey そのものを含まない（秘密・内部情報の露出防止）
    @Test
    void provisionMintsTheShippedBootWithTheRegisteredStorage() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 3, MOUNT));
        Placement placement = place(subject, "boot");

        Map<String, Object> boot = client.boot();
        assertEquals(17, boot.size(), "managed-context/1 plus the shipped storage member");
        assertEquals("boot", boot.get("type"));
        assertEquals(2, ((Number) boot.get("version")).intValue());
        assertEquals("managed-context/1", boot.get("managedContext"));
        assertEquals(ALIAS, boot.get("storageId"));
        assertEquals("session", boot.get("isolationClass"));
        assertEquals(CAPABILITY, boot.get("capabilityDigest"));
        assertEquals(MOUNT, boot.get("mountRoot"));
        assertEquals(placement.seed().getToken(), boot.get("token"));
        assertEquals(Map.of("kind", "external", "physicalKey", PHYSICAL,
                "aliasPath", ALIAS_PATH, "mountRoot", MOUNT,
                "registrationRevision", 3L), boot.get("storage"));
        // The worker's own admission predicate, mirrored: the context mount root
        // equals the storage mount root under session isolation.
        // ワーカー自身の受付条件を再現する。セッション分離時はコンテキストのマウントルートとストレージの
        // マウントルートが一致する。
        @SuppressWarnings("unchecked")
        Map<String, Object> storage = (Map<String, Object>) boot.get("storage");
        assertEquals(boot.get("mountRoot"), storage.get("mountRoot"));

        Map<String, Object> provisionBody = client.provisions.get(0);
        assertEquals(1, ((Number) provisionBody.get("protocolVersion")).intValue());
        assertEquals(placement.seed().getProvisionRequestId(), provisionBody.get("provisionRequestId"));
        assertEquals(placement.handle().getValue().get("provider"), provisionBody.get("handle"));
        assertTrue(provisionBody.get("scope") instanceof Map<?, ?>);
        String identity = String.valueOf(provisionBody.get("identity"));
        assertFalse(identity.contains(placement.seed().getToken()), "identity is token-free");
        assertFalse(identity.contains(PHYSICAL), "identity is a digest, not the physical key");
        assertEquals(RecordingClient.ENDPOINT + "/", placement.lease().getEndpoint().toString());
    }

    // 【補足】登録リビジョンが 1 → 2 に変わった後（ストレージ登録が更新された）に Broker が再起動した想定。
    // 古いリビジョンから作ったハンドルは識別情報が一致しないため、reconcile で CONFLICT（引き継ぎ不可）になる。
    @Test
    void revisionDriftMakesTheOriginalHandleUnadoptable() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "drift");
        assertTrue(subject.supportsStartupRecovery(placement.handle()));

        // A fresh provisioner must reject a handle minted from a different identity.
        // 新たなプロビジョナーは、別の識別情報から生成されたハンドルを拒否しなければならない。
        subject.close();
        subject = provisioner(registration(PROVIDER, 2, MOUNT));
        RuntimeObservation observed = join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease()));
        assertEquals(RuntimeObservation.Outcome.CONFLICT, observed.getOutcome());
    }

    // 【補足】プロバイダーの observe 応答に storage 証拠が無い場合でも、従来（フェーズ 1）と同じく READY と判定する
    // （証拠の提出は任意で、提出された場合だけ厳密に照合する）。
    @Test
    void observeWithoutStorageEvidenceKeepsPhaseOneParity() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "parity");
        assertEquals(RuntimeObservation.Outcome.READY, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
    }

    // 【補足】ここから storage 証拠（evidence）の判定テスト。プロバイダーは observe 応答で
    // 「このワーカーには登録どおりのストレージが継続してマウントされているか（continuity）」を
    // confirms / unknown / denies のいずれかで報告できる。各値の扱い:
    // - confirms: 登録と一致すれば READY として採用
    // - unknown: 所有は保つが READY にはしない（UNKNOWN）。ただしワーカーが GONE なら CONFLICT
    // - denies: 恒久的な拒否（external_storage_continuity_denied）
    // - storageRef が別リビジョン・未知のメンバー・不正な値: CONFLICT（信用しない）
    @Test
    void confirmingContinuityIsAdopted() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "confirms");
        client.storage = evidence("confirms", 1);
        assertEquals(RuntimeObservation.Outcome.READY, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
    }

    // 【補足】continuity=unknown なら UNKNOWN（判断保留）とし、lease は使える状態のまま保つ。
    @Test
    void indeterminateContinuityKeepsOwnershipButNeverReadiness() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "unknown");
        client.storage = evidence("unknown", 1);
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
        assertTrue(subject.isUsable(placement.lease()));
    }

    @Test
    void aSessionIsolatedUnknownNeverAttemptsReattach() throws Exception {
        // The design keeps reattachment on the resident (workspace-isolated)
        // profile only: a session-isolated provider without a reattach
        // endpoint must keep its placement and answer UNKNOWN, not conflict.
        // 設計上、再アタッチを使うのは常駐の Workspace 分離プロファイルだけである。
        // 再アタッチ用エンドポイントのないセッション分離プロバイダーは、配置を維持して競合ではなく
        // UNKNOWN を返す必要がある。
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "session-unknown");
        client.observeState = "UNKNOWN";
        assertEquals(RuntimeObservation.Outcome.UNKNOWN, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
        assertTrue(subject.isUsable(placement.lease()));
        assertEquals(0, client.reattaches.size());
    }

    // 【補足】ワーカーが GONE なら、storage 証拠が unknown でも CONFLICT が優先され、lease は使用不可になる。
    // 代わりのワーカーは作らない（provisions=1 のまま）。
    @Test
    void unknownStorageContinuityCannotOverrideAGoneWorker() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "gone-storage");
        client.observeState = "GONE";
        client.storage = evidence("unknown", 1);
        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
        assertFalse(subject.isUsable(placement.lease()));
        assertEquals(1, client.provisions.size());
    }

    // 【補足】provision 中のポーリングで continuity=denies が返れば、恒久的な
    // external_storage_continuity_denied で失敗する（place() を使わず手順を展開しているのはこの失敗を捕まえるため）。
    @Test
    void deniedContinuityIsAPermanentRefusal() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        RuntimeProvisionRequest request = request();
        RuntimeProvisionSeed seed = seed("denies");
        RuntimeResourceHandle handle = join(subject.ensureResource(request, seed, null));
        client.provisionResponse = Map.of("protocolVersion", 1,
                "handle", handle.getValue().get("provider"), "endpoint", RecordingClient.ENDPOINT);
        client.observeState = "RUNNING";
        client.storage = evidence("denies", 1);
        RuntimeBrokerException refused = failure(subject.provision(request, seed));
        assertEquals("external_storage_continuity_denied", refused.getCode());
        assertFalse(refused.isRetryable());
    }

    // 【補足】登録はリビジョン 1 なのに、証拠の storageRef がリビジョン 2 のもの → 別ストレージの証拠として信用せず CONFLICT。
    @Test
    void evidenceForAnotherStorageIdentityIsNeverBelieved() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "foreign");
        client.storage = evidence("confirms", 2);
        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
    }

    @Test
    void aMountNonceThisProfileCannotVerifyIsRefused() throws Exception {
        // The design's wider evidence set names mountNonce; the persisted
        // registration cannot carry one yet, so accepting the member would mean
        // ignoring an unverified claim. It is refused until S2 persists it.
        // 設計で扱う広い証拠集合には mountNonce が含まれるが、永続化される登録はまだそれを保持できない。
        // このメンバーを受け入れると未検証の主張を無視することになるため、S2 で永続化できるまでは拒否
        // する。
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "nonce");
        client.storage = Map.of("storageRef",
                ExternalWorkspaceProvisioner.storageRef(registration(PROVIDER, 1, MOUNT)),
                "mountRoot", MOUNT, "continuity", "confirms",
                "mountNonce", "nonce-a");
        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
    }

    // 【補足】storageRef（ストレージ識別子のダイジェスト）の計算方法を固定値で固定するテスト。
    // プロバイダー側も同じ方法で計算して証拠に入れるため、計算方法が変わると互換性が壊れる。
    @Test
    void theStorageRefIsTheDocumentedIdentityTuple() {
        // Pinned fixture: canonical JSON of exactly {providerId, physicalKey,
        // registrationRevision} (sorted members, integer revision), SHA-256 hex.
        // 固定のフィクスチャ。providerId、physicalKey、registrationRevision だけの正規 JSON（メンバーを
        // ソートし、リビジョンは整数）に対する、16 進表記の SHA-256。
        assertEquals("bc02fecc13c3be69643517ab58a55a200fe0ca71b9006a09947c9cc203f9ab79",
                ExternalWorkspaceProvisioner.storageRef(registration(PROVIDER, 1, MOUNT)));
        assertEquals("272884b45c2b7bdca79a3be07ad2f6c079b1bc6eb058701fb10e3348c8a17b35",
                ExternalWorkspaceProvisioner.storageRef(registration(PROVIDER, 3, MOUNT)));
    }

    // 【補足】証拠に未知のメンバー（unexpected）がある、または continuity が想定外の値（maybe）なら CONFLICT。
    // 不明な項目を黙って無視すると、検証していない主張を受け入れることになるため。
    @Test
    void malformedStorageEvidenceIsAPermanentRefusal() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "malformed");
        String storageRef = "bc02fecc13c3be69643517ab58a55a200fe0ca71b9006a09947c9cc203f9ab79";
        for (Map<String, Object> broken : List.of(
                Map.<String, Object>of("storageRef", storageRef, "mountRoot", MOUNT,
                        "continuity", "confirms", "unexpected", "value"),
                Map.<String, Object>of("storageRef", storageRef, "mountRoot", MOUNT,
                        "continuity", "maybe"))) {
            client.storage = broken;
            assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(placement.request(),
                    placement.seed(), placement.handle(), placement.lease())).getOutcome());
        }
    }

    // 【補足】STARTING / UNKNOWN は一時的な状態なので lease を使える状態のまま保ち、GONE になって初めて CONFLICT とする。
    @Test
    void transientStatesStayRetryableAndGoneNeverReplacesTheWorker() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "states");
        for (String state : List.of("STARTING", "UNKNOWN")) {
            client.observeState = state;
            RuntimeObservation observed = join(subject.reconcile(placement.request(),
                    placement.seed(), placement.handle(), placement.lease()));
            assertTrue(observed.getOutcome() == RuntimeObservation.Outcome.STARTING
                    || observed.getOutcome() == RuntimeObservation.Outcome.UNKNOWN, state);
            assertTrue(subject.isUsable(placement.lease()));
        }
        client.observeState = "GONE";
        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(placement.request(),
                placement.seed(), placement.handle(), placement.lease())).getOutcome());
    }

    // 【補足】release() は何もしない（ワーカーを止めず、プロバイダーにも問い合わせない）ことと、
    // 引数なしの supportsDrainedStop() が false（すべての Session を確実に閉じられるとは表明しない）ことを確認する。
    @Test
    void releaseIsANoOpAndNoCloseProofIsClaimed() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "release");
        int observes = client.observes.size();
        join(subject.release(placement.request(), placement.lease()));
        assertFalse(subject.supportsDrainedStop(),
                "step 3a must not claim a close proof: no Session may be left unclosable");
        assertEquals(observes, client.observes.size(), "release is not authority to stop a worker");
        assertTrue(subject.isUsable(placement.lease()));
    }

    // 【補足】外部種別の一覧が ExternalRuntimeKinds の 1 か所で定義されていることを確認する。
    // 似た名前（external-workspace-typo）や local-process を外部種別と誤判定しないこと。
    @Test
    void theFamilyIsNamedOnce() {
        assertTrue(ExternalRuntimeKinds.isExternal(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH));
        assertTrue(ExternalRuntimeKinds.isExternal(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
        assertFalse(ExternalRuntimeKinds.isExternal("local-process"));
        assertFalse(ExternalRuntimeKinds.isExternal("external-workspace-typo"));
        assertFalse(ExternalRuntimeKinds.isWorkspace(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH));
        assertTrue(ExternalRuntimeKinds.isWorkspace(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
        assertTrue(ExternalRuntimeKinds.supported().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH));
        assertTrue(ExternalRuntimeKinds.supported().contains(com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_WORKSPACE));
    }

    // 【補足】中身が同じでも種別が external-scratch のハンドルは、Workspace 用プロビジョナーの起動時復旧対象にしない。
    // 一時ワーカーを Workspace 付きワーカーと取り違えるのを防ぐため。
    @Test
    void theEphemeralScratchHandleIsNeverReinterpretedAsAWorkspace() throws Exception {
        ExternalWorkspaceProvisioner subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement placement = place(subject, "handle");
        RuntimeResourceHandle scratchShaped = new RuntimeResourceHandle(
                com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds.EXTERNAL_SCRATCH, placement.handle().getVersion(),
                placement.handle().getValue());
        assertTrue(subject.supportsStartupRecovery(placement.handle()));
        assertFalse(subject.supportsStartupRecovery(scratchShaped));
    }

    private static RuntimeBindingRecord draining(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lease, boolean drainRequested) {
        // 【補足】DRAINING（排出中）状態の保存済み binding を作る。drainRequested は「drain が要求済みか」。
        // 各引数に null や別の値を入れて、不完全・変更済みの binding を作るのにも使う。
        Instant now = Instant.now();
        return new RuntimeBindingRecord("binding-a", request, seed, 1, RuntimeBindingRecord.State.DRAINING,
                lease, handle, 1, drainRequested, "broker-a", now.plusSeconds(60), 1, 1, now, now, now);
    }

    // 【補足】保存済みの DRAINING binding を、プロビジョナー再起動後（メモリ上の配置情報なし）でも停止できることを確認する。
    // 手順:
    // 1. ensureResource でハンドルだけ作り、プロビジョナーを作り直す（再起動の模擬）
    // 2. フェイクのワーカーを立てる: attest は正しいトークンのときだけ応答、stop-drained は drained と proof を返す
    // 3. stopDrained を呼び、受領証（RuntimeDrainReceipt）が binding と一致し、停止時刻が妥当であることを確認
    // 4. attest と stop がそれぞれ 1 回、停止要求本文・storage リビジョンのヘッダーが期待どおり
    // 5. プロバイダーへの provision / observe は一度も呼ばれない（停止のために新しい資源を確保しない）
    @Test
    void savedOriginalDrainsAfterAdapterRestartWithoutObservingOrAllocating() throws Exception {
        var subject = provisioner(registration(PROVIDER, 3, MOUNT));
        var request = request();
        var seed = seed("stop");
        var handle = join(subject.ensureResource(request, seed, null));
        subject.close();
        subject = provisioner(registration(PROVIDER, 3, MOUNT));
        AtomicInteger attestations = new AtomicInteger();
        AtomicInteger stops = new AtomicInteger();
        AtomicReference<Map<String, Object>> stopBody = new AtomicReference<>();
        AtomicReference<com.sun.net.httpserver.Headers> stopHeaders = new AtomicReference<>();
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            if (!("Bearer " + seed.getToken()).equals(exchange.getRequestHeaders().getFirst("Authorization"))) {
                exchange.sendResponseHeaders(403, -1);
                exchange.close();
                return;
            }
            attestations.incrementAndGet();
            byte[] bytes = JsonCodec.encode(ManagedContextProtocol.attestationResponse(ManagedContextProtocol.boot(request, seed).toWire()));
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        worker.createContext("/internal/managed-runtime/v2/publication:stop-drained", exchange -> {
            stopBody.set(JsonCodec.parseObject(exchange.getRequestBody().readAllBytes(), "stop"));
            stopHeaders.set(exchange.getRequestHeaders());
            stops.incrementAndGet();
            byte[] bytes = JsonCodec.encode(Map.of("protocolVersion", 2, "state", "drained", "receipts", List.of(),
                    "proof", Map.of("resourceId", "f120dc54-3d91-4dbb-84e3-3ca1127a883c", "kind", "external-publication",
                            "schemaVersion", 1, "byteLength", 231, "digest", "a".repeat(64))));
            // 【補足】応答は state=drained と、排出済みデータの証明（proof: リソース ID・種別・長さ・ダイジェスト）。
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        worker.start();
        try {
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create("http://127.0.0.1:" + worker.getAddress().getPort()),
                    // 【補足】↑ 保存済み lease のエンドポイントは、上で立てたフェイクワーカーを指す。
                    seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var binding = draining(request, seed, handle, lease, true);
            // 【補足】汎用的な停止対応は表明しないが、この保存済み binding に限っては停止できる。
            assertFalse(subject.supportsDrainedStop());
            assertTrue(subject.supportsDrainedStop(binding));
            Instant before = Instant.now();
            RuntimeDrainReceipt receipt = join(subject.stopDrained(binding));
            assertTrue(receipt.matches(binding));
            assertEquals("binding-a", receipt.bindingId());
            assertEquals(1, receipt.generation());
            assertEquals(seed.getProvisionRequestId(), receipt.provisionRequestId());
            assertEquals(handle, receipt.resourceHandle());
            assertFalse(receipt.stoppedAt().isBefore(before));
            assertFalse(receipt.stoppedAt().isAfter(Instant.now()));
            org.junit.jupiter.api.Assertions.assertNull(receipt.executionMode());
            org.junit.jupiter.api.Assertions.assertNull(receipt.stopScope());
            assertEquals(1, attestations.get());
            assertEquals(1, stops.get());
            assertEquals(Map.of("protocolVersion", 2, "channel", "all"), stopBody.get());
            assertEquals("3", stopHeaders.get().getFirst("X-Qwen-Managed-Storage-Revision"));
            assertTrue(client.provisions.isEmpty());
            assertTrue(client.observes.isEmpty());
        } finally {
            worker.stop(0);
        }
    }

    // 【補足】停止対象の binding が不完全または元の配置と食い違う場合、ネットワーク通信やプロバイダー呼び出しの前に
    // 拒否することを確認する。拒否対象（すべて 409 runtime_broker_resource_conflict・再試行不可）:
    // - seed / ハンドル / lease が null
    // - 世代が 2 に変わった要求、incarnation が変わった seed、トークンが変わった seed+lease、エンドポイントが変わった lease
    // drain 未要求（drainRequested=false）なら workspace_close_identity_unverified。
    // さらに、登録リビジョンが変わった場合は汎用 conflict、プロバイダーが変わった場合は
    // external_storage_registration_mismatch で拒否する。どの場合も observe / provision の回数は増えない。
    @Test
    void drainRefusesIncompleteAndChangedOriginalsBeforeNetworkOrProviderCalls() throws Exception {
        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        Placement original = place(subject, "original");
        int observations = client.observes.size();
        var changedScope = new RuntimeScope(TENANT, ALIAS, "2", MOUNT, CAPABILITY, "session");
        var changedRequest = new RuntimeProvisionRequest(changedScope, "isolation-a", ExternalWorkspaceProvisioner.KIND, ALIAS);
        var changedSeed = new RuntimeProvisionSeed(original.seed().getProvisionRequestId(), "runtime-a", "new-incarnation",
                original.seed().getLeaseId(), original.seed().getEpoch(), original.seed().getToken());
        var changedToken = new RuntimeProvisionSeed(original.seed().getProvisionRequestId(), "runtime-a", "incarnation-a",
                original.seed().getLeaseId(), original.seed().getEpoch(), "other-token");
        var tokenLease = new RuntimeLease("runtime-a", original.lease().getEndpoint(), changedToken.getToken(),
                changedToken.getLeaseId(), changedToken.getEpoch());
        var changedEndpoint = new RuntimeLease("runtime-a", URI.create("http://127.0.0.1:1"), original.seed().getToken(),
                // 【補足】↑ エンドポイントだけ元と異なる lease（ポート 1 には何も無いので、通信すれば失敗するはず）。
                original.seed().getLeaseId(), original.seed().getEpoch());
        // 【補足】上で作った「一部だけ変えた」部品を組み合わせ、不正な binding を 7 通り用意して順に検証する。
        for (RuntimeBindingRecord invalid : List.of(
                draining(original.request(), null, original.handle(), original.lease(), true),
                draining(original.request(), original.seed(), null, original.lease(), true),
                draining(original.request(), original.seed(), original.handle(), null, true),
                draining(changedRequest, original.seed(), original.handle(), original.lease(), true),
                draining(original.request(), changedSeed, original.handle(), original.lease(), true),
                draining(original.request(), changedToken, original.handle(), tokenLease, true),
                draining(original.request(), original.seed(), original.handle(), changedEndpoint, true))) {
            assertFalse(subject.supportsDrainedStop(invalid));
            var refused = failure(subject.stopDrained(invalid));
            assertEquals(409, refused.getStatusCode());
            assertEquals("runtime_broker_resource_conflict", refused.getCode());
            assertFalse(refused.isRetryable());
        }
        var noDrain = failure(subject.stopDrained(draining(original.request(), original.seed(), original.handle(), original.lease(), false)));
        assertEquals(409, noDrain.getStatusCode());
        assertEquals("workspace_close_identity_unverified", noDrain.getCode());
        assertFalse(noDrain.isRetryable());
        assertEquals(observations, client.observes.size());
        assertEquals(1, client.provisions.size());
        subject.close();
        subject = provisioner(registration(PROVIDER, 2, MOUNT));
        var saved = draining(original.request(), original.seed(), original.handle(), original.lease(), true);
        assertFalse(subject.supportsDrainedStop(saved));
        var wrongRevision = failure(subject.stopDrained(saved));
        assertEquals(409, wrongRevision.getStatusCode());
        assertEquals("runtime_broker_resource_conflict", wrongRevision.getCode());
        assertFalse(wrongRevision.isRetryable());
        subject.close();
        subject = provisioner(registration("other-provider", 1, MOUNT));
        assertFalse(subject.supportsDrainedStop(saved));
        var wrongProvider = failure(subject.stopDrained(saved));
        assertEquals(409, wrongProvider.getStatusCode());
        // A registration that names a different provider is a misconfiguration to
        // read and confirm, not a transient conflict to retry, so the profile
        // reports the mismatch by name rather than the generic broker conflict.
        // 別のプロバイダーを指定した登録は、読み取って確認すべき設定の誤りである。再試行する一時的な競合
        // ではないため、プロファイルは Broker の汎用競合の代わりに、不一致を特定する名前を返す。
        assertEquals("external_storage_registration_mismatch", wrongProvider.getCode());
        assertFalse(wrongProvider.isRetryable());
        assertEquals(observations, client.observes.size());
        assertEquals(1, client.provisions.size());
    }

    // 【補足】drain 可否の判定中にレジストリ読み取りが失敗した場合、その再試行可能な例外を別物に変換せず、
    // 同一インスタンス（assertSame）のまま supportsDrainedStop / stopDrained の両方から伝えることを確認する。
    @Test
    void drainCapabilityPreservesRetryableRegistryFailure() throws Exception {
        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(subject, "registry-outage");
        var saved = draining(original.request(), original.seed(), original.handle(), original.lease(), true);
        subject.close();
        var unavailable = new RuntimeBrokerException(503, "runtime_external_unavailable", "Registry read failed.", true);
        provisioner = new ExternalWorkspaceProvisioner(client, (tenant, alias) -> {
            throw unavailable;
        }, PROVIDER, Duration.ofSeconds(5));
        var failure = org.junit.jupiter.api.Assertions.assertThrows(RuntimeBrokerException.class,
                () -> provisioner.supportsDrainedStop(saved));
        org.junit.jupiter.api.Assertions.assertSame(unavailable, failure);
        assertEquals(503, failure.getStatusCode());
        assertTrue(failure.isRetryable());
        org.junit.jupiter.api.Assertions.assertSame(unavailable, failure(provisioner.stopDrained(saved)));
    }

    // 【補足】close 済みのプロビジョナーで drain 判定・停止を呼ぶと、恒久的な conflict ではなく
    // 503 runtime_external_unavailable（再試行可能）になることを確認する。停止中の失敗で binding を諦めないため。
    @Test
    void shutdownMakesSavedDrainChecksRetryableInsteadOfPermanent() throws Exception {
        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(subject, "closed-executor");
        var saved = draining(original.request(), original.seed(), original.handle(), original.lease(), true);
        subject.close();

        var check = org.junit.jupiter.api.Assertions.assertThrows(
                RuntimeBrokerException.class, () -> subject.supportsDrainedStop(saved));
        assertEquals(503, check.getStatusCode());
        assertEquals("runtime_external_unavailable", check.getCode());
        assertTrue(check.isRetryable());

        var stop = failure(subject.stopDrained(saved));
        assertEquals(503, stop.getStatusCode());
        assertEquals("runtime_external_unavailable", stop.getCode());
        assertTrue(stop.isRetryable());
    }

    // 【補足】ここから reattach（再接続）のテスト。いずれも residentRequest()（Workspace 分離の常駐ワーカー）で配置し、
    // プロビジョナーを作り直して（Broker 再起動の模擬）、observe が UNKNOWN を返す状況から始める。
    // observe で判断がつかないとき、常駐プロファイルは reattach で「元のワーカーにつなぎ直せるか」をプロバイダーに問い合わせる。
    // このテスト: reattach が RUNNING・同じエンドポイント・storage 確認済みなら READY になり、
    // 代わりのワーカーは作らない。reattach 要求には元の識別情報・ハンドル・エンドポイント、
    // および storage を含む boot 文書（base の boot ではない）が入っていることも確認する。
    @Test
    void freshProvisionerReattachesAnUnknownOldBindingWithoutProvisioning() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-ready", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachState = "RUNNING";
        client.reattachStorage = evidence("confirms", 1);
        int observations = client.observes.size();
        int provisions = client.provisions.size();

        RuntimeObservation observed = join(subject.reconcile(original.request(), original.seed(),
                original.handle(), original.lease()));

        assertEquals(RuntimeObservation.Outcome.READY, observed.getOutcome());
        assertEquals(observations + 1, client.observes.size());
        assertEquals(provisions, client.provisions.size(), "reattach must not provision a replacement");
        assertEquals(1, client.reattaches.size());
        Map<String, Object> body = client.reattaches.get(0);
        assertEquals(1, ((Number) body.get("protocolVersion")).intValue());
        assertEquals(original.seed().getProvisionRequestId(), body.get("provisionRequestId"));
        assertEquals(original.handle().getValue().get("identity"), body.get("identity"));
        assertEquals(original.handle().getValue().get("provider"), body.get("handle"));
        assertEquals(original.lease().getEndpoint().toString(), body.get("endpoint"));
        @SuppressWarnings("unchecked")
        Map<String, Object> scope = (Map<String, Object>) body.get("scope");
        assertEquals("workspace", scope.get("isolationClass"));
        @SuppressWarnings("unchecked")
        Map<String, Object> reattachBoot = (Map<String, Object>) body.get("boot");
        assertEquals("managed-context/1", reattachBoot.get("managedContext"));
        @SuppressWarnings("unchecked")
        Map<String, Object> storage = (Map<String, Object>) reattachBoot.get("storage");
        assertEquals(MOUNT, storage.get("mountRoot"),
                "reattach must carry the storage-bearing boot, not the base document");
        assertTrue(subject.isUsable(original.lease()));
    }

    // 【補足】reattach が別のエンドポイント（ポート 43191）を報告したら、別のワーカーとみなして CONFLICT・lease 使用不可。
    @Test
    void reattachEndpointDriftFailsClosedWithoutProvisioning() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-drift", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachState = "RUNNING";
        client.reattachEndpoint = "http://127.0.0.1:43191";
        // 【補足】元の ENDPOINT（43190）と異なるポートを reattach 応答に設定している。
        client.reattachStorage = evidence("confirms", 1);
        int provisions = client.provisions.size();

        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(original.request(),
                original.seed(), original.handle(), original.lease())).getOutcome());
        assertEquals(1, client.reattaches.size());
        assertEquals(provisions, client.provisions.size());
        assertFalse(subject.isUsable(original.lease()));
    }

    // 【補足】reattach も UNKNOWN なら結果は UNKNOWN のまま（lease は使用可能、後で再試行できる）。
    @Test
    void reattachUnknownRemainsUnknownAndRetryable() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-unknown", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachState = "UNKNOWN";
        int provisions = client.provisions.size();

        assertEquals(RuntimeObservation.Outcome.UNKNOWN, join(subject.reconcile(original.request(),
                original.seed(), original.handle(), original.lease())).getOutcome());
        assertEquals(1, client.reattaches.size());
        assertEquals(provisions, client.provisions.size());
        assertTrue(subject.isUsable(original.lease()));
    }

    // 【補足】reattach 呼び出しが再試行可能な失敗（503 タイムアウト）なら UNKNOWN 扱いで配置を保つ。
    @Test
    void retryableReattachFailureKeepsThePlacementUsableAsUnknown() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-retryable", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachFailure = new RuntimeBrokerException(503,
                "runtime_external_provider_failed", "Reattach timed out.", true);

        assertEquals(RuntimeObservation.Outcome.UNKNOWN, join(subject.reconcile(original.request(),
                original.seed(), original.handle(), original.lease())).getOutcome());
        assertEquals(1, client.reattaches.size());
        assertTrue(subject.isUsable(original.lease()));
    }

    // 【補足】reattach が再試行不可の失敗（409 continuity_lost: ストレージの継続性が失われた）なら CONFLICT・lease 使用不可。
    @Test
    void nonRetryableReattachEvidenceFailureStaysPermanent() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-evidence", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachFailure = new RuntimeBrokerException(409,
                "ephemeral_workspace_continuity_lost", "Continuity is lost.", false);

        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(original.request(),
                original.seed(), original.handle(), original.lease())).getOutcome());
        assertEquals(1, client.reattaches.size());
        assertFalse(subject.isUsable(original.lease()));
    }

    // 【補足】reattach が GONE（ワーカー消滅）を返したら CONFLICT とし、代わりのワーカーも作らない。
    @Test
    void reattachGoneIsPermanentAndCreatesNothing() throws Exception {
        var first = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(first, "reattach-gone", residentRequest());
        first.close();

        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        client.observeState = "UNKNOWN";
        client.reattachState = "GONE";
        int provisions = client.provisions.size();

        assertEquals(RuntimeObservation.Outcome.CONFLICT, join(subject.reconcile(original.request(),
                original.seed(), original.handle(), original.lease())).getOutcome());
        assertEquals(1, client.reattaches.size());
        assertEquals(provisions, client.provisions.size());
        assertFalse(subject.isUsable(original.lease()));
    }

    // 【補足】verifyAcquisition()（READY の binding を新たに引き受けて使い始める前の検証）のテスト。
    // provision や reconcile では storage 証拠が無くても READY になれる（フェーズ 1 互換）が、
    // 引き受け（acquisition）では continuity=confirms という「肯定的な証拠」が必須であることを確認する。
    // 1. 証拠なし → runtime_external_unavailable（再試行可能）。observe は 1 回だけで、配置は保持
    // 2. drain 要求済みの binding は、observe する前に引き受けを拒否
    // 3. isWorkspaceRequest() は external-workspace 種別の要求だけを true と判定
    @Test
    void acquisitionRequiresPositiveContinuityButProvisionOnlyParityDoesNot() throws Exception {
        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        var original = place(subject, "acquire-missing");
        var ready = draining(original.request(), original.seed(), original.handle(), original.lease(), false)
                .withState(RuntimeBindingRecord.State.READY, original.lease(), Instant.now());
        int before = client.observes.size();
        assertEquals("runtime_external_unavailable", failure(subject.verifyAcquisition(ready)).getCode());
        assertEquals(before + 1, client.observes.size(), "One response supplies readiness and storage evidence");
        assertEquals(1, client.provisions.size());
        assertTrue(subject.isUsable(original.lease()), "Unknown acquisition evidence retains the original placement");
        client.storage = evidence("confirms", 1);
        failure(subject.verifyAcquisition(ready.withDrainRequested(true, Instant.now())));
        assertEquals(before + 1, client.observes.size(), "Drain refuses acquisition before observing");
        assertTrue(ExternalWorkspaceProvisioner.isWorkspaceRequest(original.request()));
        assertFalse(ExternalWorkspaceProvisioner.isWorkspaceRequest(new RuntimeProvisionRequest(scope(CAPABILITY),
                "isolation-a", ExternalRuntimeProvisioner.KIND, ALIAS)));
    }

    // 【補足】再起動後の引き受け検証の手順を確認する:
    // 1. プロバイダーに元のハンドルで 1 回だけ observe する（要求本文は元の識別情報とハンドルのみ）
    // 2. その後、ワーカー自身に attest して起動情報が一致するかを独立に確かめる
    // 3. ワーカーの runtimeIncarnation が変わっていれば、プロバイダーが RUNNING と言っても失敗
    //    （プロバイダーの報告だけではワーカーの同一性を確定できない）
    // 4. continuity=unknown なら attest する前に失敗する
    @Test
    void acquisitionAfterRestartObservesOriginalOnceThenIndependentlyAttests() throws Exception {
        var subject = provisioner(registration(PROVIDER, 1, MOUNT));
        var request = request();
        var seed = seed("acquisition");
        var handle = join(subject.ensureResource(request, seed, null));
        subject.close();
        subject = provisioner(registration(PROVIDER, 1, MOUNT));
        AtomicInteger attestations = new AtomicInteger();
        AtomicReference<Map<String, Object>> attestation = new AtomicReference<>(
                ManagedContextProtocol.attestationResponse(ManagedContextProtocol.boot(request, seed).toWire()));
        HttpServer worker = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        worker.createContext(ManagedContextProtocol.ATTEST_PATH, exchange -> {
            exchange.getRequestBody().readAllBytes();
            attestations.incrementAndGet();
            byte[] bytes = JsonCodec.encode(attestation.get());
            exchange.getResponseHeaders().set("Cache-Control", "no-store");
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, bytes.length);
            exchange.getResponseBody().write(bytes);
            exchange.close();
        });
        worker.start();
        try {
            client.endpoint = "http://127.0.0.1:" + worker.getAddress().getPort();
            // 【補足】プロバイダーはフェイクワーカーの URL を RUNNING・storage 確認済みとして報告する。
            client.observeState = "RUNNING";
            client.storage = evidence("confirms", 1);
            var lease = new RuntimeLease(seed.getProvisionalRuntimeId(), URI.create(client.endpoint), seed.getToken(), seed.getLeaseId(), seed.getEpoch());
            var ready = draining(request, seed, handle, lease, false).withState(RuntimeBindingRecord.State.READY, lease, Instant.now());
            join(subject.verifyAcquisition(ready));
            assertEquals(1, client.observes.size());
            assertEquals(Map.of("protocolVersion", 1, "provisionRequestId", seed.getProvisionRequestId(),
                    "identity", handle.getValue().get("identity"), "handle", handle.getValue().get("provider")), client.observes.get(0));
            assertEquals(1, attestations.get());
            assertTrue(client.provisions.isEmpty());
            Map<String, Object> changed = new LinkedHashMap<>(attestation.get());
            changed.put("runtimeIncarnation", "another-incarnation");
            attestation.set(changed);
            failure(subject.verifyAcquisition(ready));
            assertEquals(2, attestations.get(), "Provider readiness alone cannot establish worker identity");
            client.storage = evidence("unknown", 1);
            failure(subject.verifyAcquisition(ready));
            assertEquals(2, attestations.get(), "Missing continuity refuses before worker acquisition attestation");
        } finally {
            worker.stop(0);
        }
    }

    // 【補足】プロバイダーが observe/reattach 応答に入れる storage 証拠を作る。
    // storageRef は指定リビジョンの登録から計算するので、revision を変えると「別ストレージの証拠」になる。
    private Map<String, Object> evidence(String continuity, long revision) {
        ExternalStorageRegistry.RegisteredExternalStorage storage =
                registration(PROVIDER, revision, MOUNT);
        return Map.of("storageRef", ExternalWorkspaceProvisioner.storageRef(storage),
                "mountRoot", storage.mountRoot(), "continuity", continuity);
    }

    /** Records provider traffic and answers from mutable per-test state. （プロバイダーとの通信を記録し、テストごとに変更可能な状態に基づいて応答する。） */
    // 【補足】フィールドの意味:
    // - provisions / observes / reattaches: 受け取った要求の記録（呼び出し回数と内容の検証用）
    // - provisionResponse: provision の応答（place() が正しいハンドルに差し替える）
    // - observeState / reattachState: 返す状態（既定は STARTING / UNKNOWN）。RUNNING のときだけ endpoint を含める
    // - storage / reattachStorage: 応答に含める storage 証拠（null なら含めない）
    // - reattachFailure: reattach を失敗させる例外
    private static final class RecordingClient implements ExternalRuntimeClient {
        private static final String ENDPOINT = "http://127.0.0.1:43190";
        // 【補足】上の ENDPOINT は既定のワーカーエンドポイント（実際には接続しない固定値）。
        private final List<Map<String, Object>> provisions = new ArrayList<>();
        private final List<Map<String, Object>> observes = new ArrayList<>();
        private final List<Map<String, Object>> reattaches = new ArrayList<>();
        private Map<String, Object> provisionResponse = Map.of("protocolVersion", 1,
                "handle", Map.of("requestId", "request-a"), "endpoint", ENDPOINT);
        private String observeState = "STARTING";
        private String reattachState = "UNKNOWN";
        private RuntimeBrokerException reattachFailure;
        private String endpoint = ENDPOINT;
        private String reattachEndpoint = ENDPOINT;
        private Map<String, Object> storage;
        private Map<String, Object> reattachStorage;

        @Override
        public CompletionStage<Map<String, Object>> provision(Map<String, Object> request) {
            provisions.add(request);
            return CompletableFuture.completedFuture(provisionResponse);
        }

        @Override
        public CompletionStage<Map<String, Object>> observe(Map<String, Object> request) {
            observes.add(request);
            Map<String, Object> response = new LinkedHashMap<>();
            response.put("protocolVersion", 1);
            response.put("state", observeState);
            if ("RUNNING".equals(observeState)) {
                response.put("endpoint", endpoint);
            }
            if (storage != null) {
                response.put("storage", storage);
            }
            return CompletableFuture.completedFuture(Map.copyOf(response));
        }

        @Override
        public CompletionStage<Map<String, Object>> reattach(Map<String, Object> request) {
            reattaches.add(request);
            if (reattachFailure != null) {
                return CompletableFuture.failedFuture(reattachFailure);
            }
            Map<String, Object> response = new LinkedHashMap<>();
            response.put("protocolVersion", 1);
            response.put("state", reattachState);
            if ("RUNNING".equals(reattachState)) {
                response.put("endpoint", reattachEndpoint);
            }
            if (reattachStorage != null) {
                response.put("storage", reattachStorage);
            }
            return CompletableFuture.completedFuture(Map.copyOf(response));
        }

        // 【補足】最初の provision 要求に含まれていた boot 文書を取り出す（検証用）。
        @SuppressWarnings("unchecked")
        private Map<String, Object> boot() {
            return (Map<String, Object>) provisions.get(0).get("boot");
        }
    }
}
