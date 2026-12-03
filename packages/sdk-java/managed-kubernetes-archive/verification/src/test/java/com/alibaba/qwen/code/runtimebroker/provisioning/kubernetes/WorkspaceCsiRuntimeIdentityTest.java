package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.persistence.ManagedSchemaJdbcTemplate;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiReservationStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeAttestation;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.StoreFailureException;
import com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.transport.ManagedCsiProtocol;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.CannotCreateTransactionException;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: WorkspaceCsiRuntimeProvisioner（CSI ディスクをマウントした Runtime Pod を Kubernetes に作る処理）と
// WorkspaceCsiRuntimeIdentity（作った Pod・Secret・ノード等の「身元（identity）」をハンドルに固定し、後で照合する処理）の結合テスト。
// 全体の流れ（本番と同じ順序）:
// 1. reserveResource(): DB 上で CSI ストレージの予約を取る。
// 2. ensureResource(): 保護リソースを検証（WorkspaceCsiResourceGuard）→ Secret（boot.json）と Pod を 1 回ずつ作成 →
//    Pod 内ワーカーへの CSI attestation（RuntimeTransport.attestCsi）で実際にマウントされたディスクを確認 →
//    身元を固定したリソースハンドルを返す。
// 3. provision(): リース（接続情報）を返す。reconcile(): 既存 Pod が固定した身元のままか照合（READY/CONFLICT/UNKNOWN）。
// 4. confirm()/release(): 利用確認と解放。
// 最重要の不変条件は「Pod を二重に作らない・別物の Pod を採用（adopt）しない」こと。多くのテストが api.creates == 2
// （Secret 1 + Pod 1）を確認しているのはそのため。
// モック: Api は KubernetesRuntimeClient の偽実装（作成されたオブジェクトを objects に保持）、RuntimeTransport は Mockito モック。
// DB は H2 で、JdbcRuntimeBindingRepository と WorkspaceCsiReservationStore は本物を使う。
class WorkspaceCsiRuntimeIdentityTest {
    // 【補足】Pod のコンテナイメージはダイジェスト固定（@sha256:...）。タグ指定だと中身が差し替わる可能性があるため。
    private static final String IMAGE = "registry.example/worker@sha256:" + "a".repeat(64);
    private static final String UID = "11111111-1111-4111-8111-111111111111";
    private static final List<String> COMMAND = List.of("node", "/opt/qwen/dist/cli.js");
    private final WorkspaceCsiRegistration registration = new WorkspaceCsiRegistration("tenant", "storage", "cluster", "runtime",
            "claim", "pvc-uid", "volume", "pv-uid", "diskplugin.csi.alibabacloud.com", "handle", "backend", "serial", "/workspace", 1);
    private final com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity protection = new com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity(
            UID, "protect", UID, 1, "protect-binding", UID, 1);
    private DriverManagerDataSource source;
    private JdbcRuntimeBindingRepository bindings;
    private WorkspaceCsiReservationStore storage;
    private RuntimeBindingRecord original;
    private Api api;
    private RuntimeTransport transport;
    private final AtomicInteger attestations = new AtomicInteger();
    private Runnable afterAttestation = () -> {};

    // 【補足】共通準備（一部テストはループ内で手動で再実行して状態を初期化する）:
    // 1. H2 DB を作り、CSI 登録情報を WorkspaceCsiReservationStore に登録。
    // 2. ワークスペース分離の要求でバインディングを作り、操作を claim した状態（original）にする。
    // 3. transport.attest は seed の値をそのまま返す正常な attestation、transport.attestCsi は
    //    ManagedCsiProtocol.boot() で起動情報を組み立て、マウント情報（デバイス・ディスクシリアル等）付きの応答を返す。
    //    attestCsi の呼び出し回数を attestations で数え、応答直前に afterAttestation フックを実行する。
    @BeforeEach
    void setUp() {
        source = new DriverManagerDataSource("jdbc:h2:mem:provenance-" + UUID.randomUUID()
                + ";MODE=MySQL;DB_CLOSE_DELAY=-1;DATABASE_TO_LOWER=TRUE", "sa", "");
        ManagedSchema.initialize(source);
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        storage = new WorkspaceCsiReservationStore(new ManagedSchemaJdbcTemplate(source), new DataSourceTransactionManager(source), new ObjectMapper());
        storage.register(registration);
        var request = new RuntimeProvisionRequest(new RuntimeScope("tenant", "workspace", "1", "/workspace",
                WorkspaceExecutionProfile.CAPABILITY_DIGEST, "workspace"), null, "kubernetes-workspace", "storage");
        var created = bindings.findOrCreate(request);
        original = bindings.claimOperation(created.getBindingId(), "owner", Duration.ofMinutes(5));
        api = new Api();
        transport = mock(RuntimeTransport.class);
        when(transport.attest(any(), any(), any())).thenAnswer(call -> {
            RuntimeProvisionRequest requested = call.getArgument(1);
            RuntimeProvisionSeed seed = call.getArgument(2);
            return CompletableFuture.completedFuture(new RuntimeAttestation(seed.getProvisionalRuntimeId(), seed.getGatewayIncarnation(),
                    seed.getLeaseId(), seed.getEpoch(), requested.getScope(), seed.getProvisionRequestId(), requested.getStorageId()));
        });
        when(transport.attestCsi(any(), any(), any(), any(), any())).thenAnswer(call -> {
            attestations.incrementAndGet();
            RuntimeProvisionRequest requested = call.getArgument(1);
            RuntimeProvisionSeed seed = call.getArgument(2);
            Map<String, Object> tuple = call.getArgument(3);
            Map<String, Object> pod = call.getArgument(4);
            var boot = ManagedCsiProtocol.boot(requested, seed, tuple);
            var response = Map.of("protocolVersion", 1, "managedCsi", ManagedCsiProtocol.PROTOCOL,
                    "context", WorkspaceCsiRuntimeIdentity.context(boot), "storage", tuple, "pod", pod,
                    "mount", Map.of("mountId", "9", "device", "259:1", "source", "/dev/nvme1n1", "diskSerial", "serial",
                            "rootDevice", "66305", "rootInode", "2"));
            afterAttestation.run();
            return CompletableFuture.completedFuture(response);
        });
    }

    // 【補足】正常系の一巡: 予約 → 作成（Secret と Pod の計 2 件、attestCsi 2 回）→ ハンドル保存 → provision → attestation 保存。
    // 保存したレコードは WorkspaceCsiRuntimeIdentity.verify() に通り、Pod UID・boot バージョン 3 を復元できる。
    // ハンドルにトークン（秘密）を含めないこと、Pod が restartPolicy=Never・SA トークン自動マウントなし・
    // host 名前空間の共有なしで、PVC と QWEN_POD_UID を含むことも確認する。
    // 再起動後（リポジトリ・プロビジョナーを作り直し）も reconcile で READY、confirm/release でき、追加作成は起きない。
    @Test
    void freshApiIdentityPersistsReloadsAndRestoresOnlyOriginalObjects() {
        RuntimeResourceHandle handle;
        RuntimeLease lease;
        try (var provider = provider()) {
            provider.reserveResource(original);
            handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(api.creates).isEqualTo(2);
            assertThat(attestations).hasValue(2);
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            lease = join(provider.provision(original.getRequest(), original.getProvisionSeed()));
            original = bindings.compareAndSet(original, original.withAttestation(lease, handle, Instant.now(), Instant.now()));
            WorkspaceCsiRuntimeIdentity.verify(original);
            assertThat(WorkspaceCsiRuntimeIdentity.expectedPod(original).get("uid")).isEqualTo(UID);
            assertThat(WorkspaceCsiRuntimeIdentity.boot(original).get("version")).isEqualTo(3);
            assertThat(new String(WorkspaceCsiRuntimeIdentity.bytes(handle.getValue()), StandardCharsets.UTF_8))
                    .doesNotContain(original.getProvisionSeed().getToken());
            var pod = api.objects.get("pods");
            assertThat(nested(pod, "spec").get("restartPolicy")).isEqualTo("Never");
            assertThat(nested(pod, "spec").get("automountServiceAccountToken")).isEqualTo(false);
            assertThat(nested(pod, "spec")).doesNotContainKeys("hostNetwork", "hostPID", "hostIPC");
            assertThat(new String(WorkspaceCsiRuntimeIdentity.bytes(pod), StandardCharsets.UTF_8)).contains("persistentVolumeClaim", "QWEN_POD_UID");
        }
        var reloaded = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32])).findById(original.getBindingId());
        WorkspaceCsiRuntimeIdentity.verify(reloaded);
        try (var restarted = provider()) {
            assertThat(join(restarted.reconcile(reloaded.getRequest(), reloaded.getProvisionSeed(), reloaded.getResourceHandle(), lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.READY);
            join(restarted.confirm(reloaded.getRequest(), lease));
            join(restarted.release(reloaded.getRequest(), lease));
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】最初のバインディングを RELEASED にし、所有者行の CSI リビジョンを 2 に進めた後、同じストレージを使う
    // 後続の常駐ワークスペース（later-workspace）が予約を取り直すケース。予約リビジョンは 3 になり、
    // attestation や読み取り専用の reconcile を経ても予約が失われない（リビジョン 3 のまま）ことを検証する。
    @Test
    void laterResidentReservationSurvivesAttestationAndReadonlyReconciliation() {
        bindings.compareAndSet(original, original.withState(RuntimeBindingRecord.State.RELEASED, null, Instant.now()));
        var jdbc = new ManagedSchemaJdbcTemplate(source);
        jdbc.update("UPDATE ma_storage_owner SET csi_revision = 2, tenant_id = 'tenant'");
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', 'later-workspace', 1, 'storage', 'resident', ?, ?, 'ACTIVE')",
                WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        var request = new RuntimeProvisionRequest(new RuntimeScope("tenant", "later-workspace", "1", "/workspace",
                com.alibaba.qwen.code.runtimebroker.ResidentWorkspaceProfile.CAPABILITY_DIGEST, "workspace"),
                null, "kubernetes-workspace", "storage");
        original = bindings.claimOperation(bindings.findOrCreate(request).getBindingId(), "owner", Duration.ofMinutes(5));
        try (var provider = provider()) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(request, original.getProvisionSeed(), null));
            assertThat(nested(handle.getValue(), "storage").get("reservationRevision")).isEqualTo("3");
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            var lease = join(provider.provision(request, original.getProvisionSeed()));
            original = bindings.compareAndSet(original, original.withAttestation(lease, handle, Instant.now(), Instant.now()));
            assertThat(join(provider.reconcile(request, original.getProvisionSeed(), handle, lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.READY);
            join(provider.confirm(request, lease));
            assertThat(api.creates).isEqualTo(2);
            assertThat(storage.inspect(registration).revision()).isEqualTo(3);
        }
    }

    // 【補足】作成前から Secret/Pod が存在する場合は採用せず拒否（作成 0 回）。
    // 作成要求の応答が失われた（結果不明の）場合は拒否し、再試行しても追加で作成しない。予約は RESERVED のまま残す。
    // 「既にある何か」を自分が作ったものと誤認したり、結果不明のまま二重作成したりするのを防ぐ。
    @Test
    void existingOrAmbiguousCreateNeverAdoptsOrCreatesAnotherPod() {
        for (String resource : List.of("secrets", "pods")) {
            api = new Api();
            api.objects.put(resource, Map.of("existing", true));
            try (var provider = provider()) {
                provider.reserveResource(original);
                refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                assertThat(api.creates).isZero();
            }
        }
        for (String resource : List.of("secrets", "pods")) {
            api = new Api();
            api.loseReply = resource;
            try (var provider = provider()) {
                provider.reserveResource(original);
                refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                int creates = api.creates;
                refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                assertThat(api.creates).isEqualTo(creates);
                assertThat(storage.inspect(registration).phase()).isEqualTo("RESERVED");
            }
        }
    }

    // 【補足】ハンドル作成後に次のいずれかが変わると reconcile は CONFLICT を返すことを検証する（各ケースで setUp() からやり直す）:
    // Pod/Secret/Node の UID（作り直された）、コンテナ ID・イメージ ID・再起動回数、hostNetwork 追加、
    // SA トークン設定の欠落、ノード名・Pod IP の変化、Secret の boot.json 改ざん、エフェメラルコンテナ（デバッグ用）の追加、
    // 保護ポリシーの世代変化。restartCount が 0 のままでもコンテナ ID が変われば別物と判断する点がポイント。
    @Test
    void refusesReplacementAndContainerChangesEvenWhenRestartCountRemainsZero() {
        List<Consumer<Api>> changes = List.of(
                value -> nested(value.objects.get("pods"), "metadata").put("uid", UUID.randomUUID().toString()),
                value -> nested(value.objects.get("secrets"), "metadata").put("uid", UUID.randomUUID().toString()),
                value -> nested(value.objects.get("nodes"), "metadata").put("uid", UUID.randomUUID().toString()),
                value -> value.containerStatus().put("containerID", "containerd://" + "c".repeat(64)),
                value -> value.containerStatus().put("imageID", "sha256:" + "c".repeat(64)),
                value -> value.containerStatus().put("restartCount", 1),
                value -> nested(value.objects.get("pods"), "spec").put("hostNetwork", true),
                value -> nested(value.objects.get("pods"), "spec").remove("automountServiceAccountToken"),
                value -> nested(value.objects.get("pods"), "spec").put("nodeName", "different"),
                value -> nested(value.objects.get("pods"), "status").put("podIP", "10.4.0.9"),
                value -> nested(value.objects.get("secrets"), "data").put("boot.json", "e30="),
                value -> nested(value.objects.get("pods"), "spec").put("ephemeralContainers", List.of(Map.of("name", "debug"))),
                value -> nested(value.objects.get("validatingadmissionpolicies"), "metadata").put("generation", 2));
        for (var change : changes) {
            setUp();
            try (var provider = provider()) {
                provider.reserveResource(original);
                var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
                change.accept(api);
                assertThat(join(provider.reconcile(original.getRequest(), original.getProvisionSeed(), handle, null)).getOutcome())
                        .isEqualTo(RuntimeObservation.Outcome.CONFLICT);
                assertThat(api.creates).isEqualTo(2);
            }
        }
    }

    // 【補足】予約ストレージ（DB）の一時障害中、reconcile は UNKNOWN を返しリースは使用不可になるが、
    // Pod を作り直したりバインディングを書き換えたりはしない。DB が復旧すると READY に戻り、confirm できることを検証する。
    // Mockito の spy で inspect() だけ例外を投げさせ、doCallRealMethod() で元の挙動に戻している。
    @Test
    void storageObservationOutagesStayUnknownAndRecoverWithoutReplacingThePod() {
        for (RuntimeException outage : List.of(
                new DataAccessResourceFailureException("temporary SQL outage"),
                new CannotCreateTransactionException("temporary connection outage"))) {
            setUp();
            storage = spy(storage);
            try (var provider = provider()) {
                provider.reserveResource(original);
                var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
                var lease = join(provider.provision(original.getRequest(), original.getProvisionSeed()));
                var reservation = storage.inspect(registration);
                doThrow(new StoreFailureException("CSI reservation storage is unavailable", outage))
                        .when(storage).inspect(registration);
                for (int retry = 0; retry < 2; retry++) {
                    assertThat(join(provider.reconcile(original.getRequest(), original.getProvisionSeed(), handle, lease)).getOutcome())
                            .isEqualTo(RuntimeObservation.Outcome.UNKNOWN);
                    assertThat(provider.isUsable(lease)).isFalse();
                }
                doCallRealMethod().when(storage).inspect(registration);
                assertThat(storage.inspect(registration)).isEqualTo(reservation);
                assertThat(join(provider.reconcile(original.getRequest(), original.getProvisionSeed(), handle, lease)).getOutcome())
                        .isEqualTo(RuntimeObservation.Outcome.READY);
                join(provider.confirm(original.getRequest(), lease));
                assertThat(api.creates).isEqualTo(2);
                assertThat(bindings.findById(original.getBindingId()).getVersion()).isEqualTo(original.getVersion());
            }
        }
    }

    // 【補足】他者起因の失敗（別バインディングのシードでの provision、偽造ハンドル、別ストレージの confirm）では
    // 元の配置のリースは使用可能なまま。一方、元の Pod 自体が消えて confirm に失敗した場合は使用不可になる。
    // 攻撃者や誤った要求が正規の Pod を無効化できないことの確認。
    @Test
    void foreignFailuresCannotRevokeTheOriginalPlacementButItsOwnFailureDoes() {
        try (var provider = provider()) {
            provider.reserveResource(original);
            var request = original.getRequest();
            var seed = original.getProvisionSeed();
            var handle = join(provider.ensureResource(request, seed, null));
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            var lease = join(provider.provision(request, seed));
            assertThat(provider.isUsable(lease)).isTrue();
            refused(provider.provision(request, RuntimeProvisionSeed.create("another-binding", 1)));
            assertThat(provider.isUsable(lease)).isTrue();
            var forged = new RuntimeResourceHandle(handle.getKind(), handle.getVersion(), Map.of("forged", true));
            assertThat(join(provider.reconcile(request, seed, forged, lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.CONFLICT);
            refused(provider.ensureResource(request, seed, forged));
            assertThat(provider.isUsable(lease)).isTrue();
            var wrongRequest = new RuntimeProvisionRequest(request.getScope(), null, "kubernetes-workspace", "other-storage");
            refused(provider.confirm(wrongRequest, lease));
            assertThat(provider.isUsable(lease)).isTrue();
            join(provider.confirm(request, lease));
            api.objects.remove("pods");
            refused(provider.confirm(request, lease));
            assertThat(provider.isUsable(lease)).isFalse();
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】attestation 2 回の後の最終受け入れ確認（バインディングの再読込）で DB 障害が起きた場合、
    // ensureResource は失敗し、今回新たに作った配置のリースだけを使用不可にすることを検証する。
    @Test
    void failedFinalAdmissionRevokesOnlyTheFreshPlacementItCreated() {
        bindings = spy(bindings);
        doAnswer(call -> {
            if (attestations.get() >= 2) {
                throw new DataAccessResourceFailureException("final admission unavailable");
            }
            return call.callRealMethod();
        }).when(bindings).findById(any());
        try (var provider = provider()) {
            provider.reserveResource(original);
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            var lease = WorkspaceCsiRuntimeIdentity.lease(original.getProvisionSeed(), Map.of("podIp", "10.4.0.8"));
            assertThat(attestations).hasValue(2);
            assertThat(provider.isUsable(lease)).isFalse();
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】attestation の最中にコンテナ ID が変わった場合、ハンドルを返さず拒否する。
    // また保護リソース検証（PVC UID 不一致）に失敗した場合は、何も作成せず拒否する。
    @Test
    void changesDuringAttestationAndFailedProtectionCannotReturnAHandle() {
        afterAttestation = () -> api.containerStatus().put("containerID", "containerd://" + "c".repeat(64));
        try (var provider = provider()) {
            provider.reserveResource(original);
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(api.creates).isEqualTo(2);
        }
        api = new Api();
        nested(api.objects.get("persistentvolumeclaims"), "metadata").put("uid", "foreign");
        try (var provider = provider()) {
            provider.reserveResource(original);
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(api.creates).isZero();
        }
    }

    // 【補足】attestation の最中に退役（beginRetirement）が始まった場合、遅れて得たハンドルは返さず、
    // バインディングは DRAINING・ハンドル未設定、予約も DRAINING のまま保持される（保持者を失わない）ことを検証する。
    @Test
    void retirementDuringAttestationKeepsTheHolderAndCannotReturnTheLateHandle() {
        afterAttestation = () -> storage.beginRetirement(registration, bindings, original,
                storage.inspect(registration), UUID.randomUUID().toString());
        try (var provider = provider()) {
            provider.reserveResource(original);
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            var sealed = bindings.findById(original.getBindingId());
            assertThat(sealed.getState()).isEqualTo(RuntimeBindingRecord.State.DRAINING);
            assertThat(sealed.getResourceHandle()).isNull();
            assertThat(storage.inspect(registration).phase()).isEqualTo("DRAINING");
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】DB に保存していないハンドルを呼び出し側が渡しても、再起動後のプロビジョナーはそれを根拠に既存 Pod を採用しない
    // （reconcile は CONFLICT、ensureResource は拒否）。身元の根拠は DB に永続化されたものだけ、という原則の確認。
    @Test
    void suppliedButUnpersistedHandleCannotAuthorizeReadonlyAdoption() {
        try (var provider = provider()) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            try (var restarted = provider()) {
                assertThat(join(restarted.reconcile(original.getRequest(), original.getProvisionSeed(), handle, null)).getOutcome())
                        .isEqualTo(RuntimeObservation.Outcome.CONFLICT);
                refused(restarted.ensureResource(original.getRequest(), original.getProvisionSeed(), handle));
                assertThat(api.creates).isEqualTo(2);
            }
        }
    }

    // 【補足】作成直後の Pod が未 Ready で、3 回目の読み取りで Ready になる状況を作る。その間にバインディングの操作リースが
    // 更新（renewOperation、版が上がる）されても、ensureResource は待機を続けて成功することを検証する。
    // 版が上がったことを「他者に奪われた」と誤判定しないこと（自分の更新は許容する）の確認。
    @Test
    void pendingPodReadinessSurvivesRenewalBetweenAdmissionReads() {
        var pendingReads = new AtomicInteger();
        var renewals = new AtomicInteger();
        api.changeCreatedPod = pod -> WorkspaceCsiRuntimeIdentity.map(
                ((List<?>) nested(pod, "status").get("containerStatuses")).getFirst()).put("ready", false);
        api.observePod = pod -> {
            if (pendingReads.incrementAndGet() >= 3) {
                api.containerStatus().put("ready", true);
            }
        };
        bindings = spy(bindings);
        doAnswer(call -> {
            RuntimeBindingRecord snapshot = (RuntimeBindingRecord) call.callRealMethod();
            if (pendingReads.get() > 0) {
                var renewed = bindings.renewOperation(snapshot.getBindingId(), snapshot.getOperationOwner(),
                        snapshot.getOperationGeneration(), Duration.ofMinutes(5));
                assertThat(renewed).isNotNull();
                assertThat(renewed.getVersion()).isGreaterThan(snapshot.getVersion());
                renewals.incrementAndGet();
            }
            return snapshot;
        }).when(bindings).findById(any());
        try (var provider = provider()) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(pendingReads).hasValueGreaterThanOrEqualTo(3);
            assertThat(renewals).hasValueGreaterThanOrEqualTo(2);
            assertThat(handle.getKind()).isEqualTo("kubernetes-workspace");
            assertThat(storage.inspect(registration).phase()).isEqualTo("RESERVED");
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】予約前（reserveResource 未実行）や、操作リースの期限切れ（operation_lease_until を 2000 年に設定）では
    // 何も作成せずに拒否することを検証する。
    @Test
    void expiredClaimAndNoAdmissionCauseZeroCreates() {
        try (var provider = provider()) {
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            provider.reserveResource(original);
            new ManagedSchemaJdbcTemplate(source).update("UPDATE ma_runtime_binding SET operation_lease_until = 946684800000");
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(api.creates).isZero();
        }
    }

    // 【補足】作成された Pod が API サーバー側（Admission Webhook 等）で危険な形に変更されていた場合、attestation 前に拒否する:
    // root 実行（runAsUser=0、runAsNonRoot=false）、hostUsers=false、hostAliases、sysctls、hostPID、
    // SA トークン設定の欠落、ワークスペース PVC の readOnly 化。いずれも attestCsi は呼ばれない（0 回）。
    @Test
    void newPodRejectsUnsafeDefaultsWhileAcceptingOmittedCoreFalseBooleans() {
        for (var change : List.<Consumer<Map<String, Object>>>of(
                pod -> {
                    var container = WorkspaceCsiRuntimeIdentity.map(((List<?>) nested(pod, "spec").get("containers")).getFirst());
                    nested(container, "securityContext").put("runAsUser", 0);
                },
                pod -> {
                    var container = WorkspaceCsiRuntimeIdentity.map(((List<?>) nested(pod, "spec").get("containers")).getFirst());
                    nested(container, "securityContext").put("runAsNonRoot", false);
                },
                pod -> nested(pod, "spec").put("hostUsers", false),
                pod -> nested(pod, "spec").put("hostAliases", List.of(Map.of("ip", "127.0.0.1", "hostnames", List.of("override")))),
                pod -> nested(nested(pod, "spec"), "securityContext").put("sysctls", List.of(Map.of("name", "kernel.shm_rmid_forced", "value", "0"))),
                pod -> nested(pod, "spec").put("hostPID", true),
                pod -> nested(pod, "spec").remove("automountServiceAccountToken"),
                pod -> {
                    var volumes = (List<?>) nested(pod, "spec").get("volumes");
                    var pvc = WorkspaceCsiRuntimeIdentity.map(volumes.get(1));
                    nested(pvc, "persistentVolumeClaim").put("readOnly", true);
                })) {
            api = new Api();
            api.changeCreatedPod = change;
            try (var provider = provider()) {
                provider.reserveResource(original);
                refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                assertThat(attestations).hasValue(0);
                assertThat(api.creates).isEqualTo(2);
            }
        }
    }

    // 【補足】Kubernetes API サーバーが自動で補う既定値（hostNetwork=false、dnsPolicy、schedulerName、
    // terminationGracePeriodSeconds、terminationMessagePath 等）が付いていても、安全な値なので受理されることを検証する。
    @Test
    void optionalApiDefaultsDoNotBecomeRequiredPodFields() {
        api.changeCreatedPod = pod -> {
            var spec = nested(pod, "spec");
            spec.putAll(Map.of("hostNetwork", false, "hostPID", false, "hostIPC", false,
                    "dnsPolicy", "ClusterFirst", "schedulerName", "default-scheduler", "terminationGracePeriodSeconds", 30));
            var container = WorkspaceCsiRuntimeIdentity.map(((List<?>) spec.get("containers")).getFirst());
            container.putAll(Map.of("terminationMessagePath", "/dev/termination-log", "terminationMessagePolicy", "File"));
        };
        try (var provider = provider()) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(handle).isNotNull();
            assertThat(attestations).hasValue(2);
        }
    }

    // 【補足】Admission で付与された正当な dnsConfig は身元の一部として固定（pin）され、再起動後も同じハンドルが得られ READY。
    // ただしネームサーバーが 1 つでも変わると CONFLICT になる（DNS 乗っ取りによる通信先すり替えを検出）。
    @Test
    void admittedDnsConfigurationIsPinnedAcrossProvisionAndRestart() {
        var dns = Map.of("nameservers", List.of("169.254.20.10", "192.168.0.10"),
                "searches", List.of("runtime.svc.cluster.local", "svc.cluster.local", "cluster.local"),
                "options", List.of(Map.of("name", "ndots", "value", "3"),
                        Map.of("name", "timeout", "value", "1"), Map.of("name", "attempts", "value", "2")));
        api.changeCreatedPod = pod -> nested(pod, "spec").put("dnsConfig", dns);
        RuntimeResourceHandle handle;
        RuntimeLease lease;
        try (var provider = provider()) {
            provider.reserveResource(original);
            handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(attestations).hasValue(2);
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            lease = join(provider.provision(original.getRequest(), original.getProvisionSeed()));
            original = bindings.compareAndSet(original, original.withAttestation(lease, handle, Instant.now(), Instant.now()));
        }
        var reloaded = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]))
                .findById(original.getBindingId());
        try (var restarted = provider()) {
            assertThat(join(restarted.ensureResource(reloaded.getRequest(), reloaded.getProvisionSeed(), reloaded.getResourceHandle())))
                    .isEqualTo(handle);
            assertThat(join(restarted.reconcile(reloaded.getRequest(), reloaded.getProvisionSeed(), handle, lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.READY);
            var changedDns = new LinkedHashMap<>(dns);
            changedDns.put("nameservers", List.of("169.254.20.10", "192.168.0.11"));
            nested(api.objects.get("pods"), "spec").put("dnsConfig", changedDns);
            assertThat(join(restarted.reconcile(reloaded.getRequest(), reloaded.getProvisionSeed(), handle, lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.CONFLICT);
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】不正な dnsConfig（オブジェクトでない、未知キー、型違い、ネームサーバー 4 件以上、改行を含む検索ドメイン
    // ＝resolv.conf への注入、名前のないオプション、値が数値等）は attestation 前に拒否する。
    @Test
    void malformedAdmissionDnsCannotReachAttestation() {
        for (Object dns : List.of("not-an-object", Map.of("unknown", true), Map.of("nameservers", "192.0.2.1"),
                Map.of("nameservers", List.of(1)), Map.of("nameservers", List.of("192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4")),
                Map.of("searches", List.of("cluster.local\noptions rotate")), Map.of("options", List.of("rotate")),
                Map.of("options", List.of(Map.of("value", "3"))), Map.of("options", List.of(Map.of("name", "ndots", "value", 3))),
                Map.of("options", List.of(Map.of("name", "ndots", "value", "3", "unknown", true))))) {
            api = new Api();
            api.changeCreatedPod = pod -> nested(pod, "spec").put("dnsConfig", dns);
            try (var provider = provider()) {
                provider.reserveResource(original);
                refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
                assertThat(attestations).hasValue(0);
                assertThat(api.creates).isEqualTo(2);
            }
        }
    }

    // 【補足】@CsvSource の各行を (pullSecrets, priorityClass) の組として 3 通り実行するパラメータ化テスト。
    // Kubernetes 組み込みの Admission が付ける imagePullSecrets（ServiceAccount 由来）や priorityClassName は
    // 受理され、身元に含めたうえで再起動後も同じハンドル・READY になることを検証する。
    @ParameterizedTest
    @CsvSource({"true,false", "false,true", "true,true"})
    void acceptsBuiltinServiceAccountAndPriorityAdmissionFields(boolean pullSecrets, boolean priorityClass) {
        var fields = new LinkedHashMap<String, Object>();
        if (pullSecrets) {
            fields.put("imagePullSecrets", List.of(Map.of("name", "registry-pull-secret")));
        }
        if (priorityClass) {
            fields.put("priorityClassName", "default-priority");
        }
        api.changeCreatedPod = pod -> nested(pod, "spec").putAll(fields);
        RuntimeResourceHandle handle;
        RuntimeLease lease;
        try (var provider = provider()) {
            provider.reserveResource(original);
            handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(nested(api.objects.get("pods"), "spec")).containsAllEntriesOf(fields);
            assertThat(attestations).hasValue(2);
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            lease = join(provider.provision(original.getRequest(), original.getProvisionSeed()));
            original = bindings.compareAndSet(original, original.withAttestation(lease, handle, Instant.now(), Instant.now()));
        }
        var reloaded = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]))
                .findById(original.getBindingId());
        try (var restarted = provider()) {
            assertThat(join(restarted.ensureResource(reloaded.getRequest(), reloaded.getProvisionSeed(), reloaded.getResourceHandle())))
                    .isEqualTo(handle);
            assertThat(join(restarted.reconcile(reloaded.getRequest(), reloaded.getProvisionSeed(), reloaded.getResourceHandle(), lease)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.READY);
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】Secret 作成の応答が期限（300ms）内に返らない場合、ensureResource は失敗し、
    // 期限後に応答が届いても Pod は作成されない（作成は Secret の 1 回だけ）ことを検証する。
    @Test
    void timedOutSecretReplyCannotStartPodAfterTheDeadline() {
        api.secretReply = new CompletableFuture<>();
        try (var provider = provider(Duration.ofMillis(300), List.of())) {
            provider.reserveResource(original);
            refused(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            api.secretReply.complete(api.objects.get("secrets"));
            assertThat(api.creates).isEqualTo(1);
            assertThat(api.objects).doesNotContainKey("pods");
        }
    }

    // 【補足】ワーカー成果物（不変 ConfigMap、名前・UID・SHA-256 を WorkerArtifact で指定）を Pod にマウントし
    // （/var/run/qwen-worker-parts）、後で ConfigMap の中身が書き換えられたら reconcile が CONFLICT になることを検証する。
    @Test
    void immutableArtifactBytesAndUidArePinnedAndRevalidated() throws Exception {
        byte[] chunk = "compressed-test-input".getBytes(StandardCharsets.UTF_8);
        String sha = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(chunk));
        api.objects.put("configmaps", copy(Map.of("apiVersion", "v1", "kind", "ConfigMap", "immutable", true,
                "metadata", Map.of("name", "worker-000", "namespace", "runtime", "uid", UID),
                "binaryData", Map.of("chunk", Base64.getEncoder().encodeToString(chunk)))));
        try (var provider = provider(Duration.ofSeconds(5), List.of(new com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact("worker-000", UID, sha)))) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            assertThat(new String(WorkspaceCsiRuntimeIdentity.bytes(api.objects.get("pods")), StandardCharsets.UTF_8))
                    .contains("/var/run/qwen-worker-parts", "000");
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            nested(api.objects.get("configmaps"), "binaryData").put("chunk", "Y2hhbmdlZA==");
            assertThat(join(provider.reconcile(original.getRequest(), original.getProvisionSeed(), handle, null)).getOutcome())
                    .isEqualTo(RuntimeObservation.Outcome.CONFLICT);
            assertThat(api.creates).isEqualTo(2);
        }
    }

    // 【補足】公開 API の WorkspaceCsiRuntimeIdentity.verify() は、ハンドル未設定、版の違う／旧形式のハンドル、
    // シードに結び付いた値（bootDigest）を書き換えたハンドルをすべて拒否することを検証する。
    @Test
    void publicIdentityReaderRejectsNullLegacyAndChangedSeedBoundPins() {
        assertThatThrownBy(() -> WorkspaceCsiRuntimeIdentity.verify(original)).isInstanceOf(RuntimeBrokerException.class);
        try (var provider = provider()) {
            provider.reserveResource(original);
            var handle = join(provider.ensureResource(original.getRequest(), original.getProvisionSeed(), null));
            original = bindings.compareAndSet(original, original.withResourceHandle(handle, Instant.now()));
            var lease = join(provider.provision(original.getRequest(), original.getProvisionSeed()));
            var ready = original.withAttestation(lease, handle, Instant.now(), Instant.now());
            for (var invalid : List.of(new RuntimeResourceHandle("kubernetes-workspace", 3, Map.of("podUid", UID)),
                    new RuntimeResourceHandle("kubernetes-workspace", 1, Map.of("podUid", UID)))) {
                assertThatThrownBy(() -> WorkspaceCsiRuntimeIdentity.verify(ready.withResourceHandle(invalid, Instant.now())))
                        .isInstanceOf(RuntimeBrokerException.class);
            }
            var changed = new LinkedHashMap<>(handle.getValue());
            changed.put("bootDigest", "f".repeat(64));
            assertThatThrownBy(() -> WorkspaceCsiRuntimeIdentity.verify(ready.withResourceHandle(
                    new RuntimeResourceHandle("kubernetes-workspace", 1, changed), Instant.now()))).isInstanceOf(RuntimeBrokerException.class);
        }
    }

    private WorkspaceCsiRuntimeProvisioner provider() {
        return provider(Duration.ofSeconds(5), List.of());
    }

    // 【補足】テスト対象のプロビジョナーを組み立てる。保護ガードと Kubernetes クライアントには同じ偽 Api を渡す。
    // provider() を複数回呼ぶことで「Broker の再起動」を模擬する（メモリ上の状態は引き継がれない）。
    private WorkspaceCsiRuntimeProvisioner provider(Duration timeout, List<com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact> artifacts) {
        return new WorkspaceCsiRuntimeProvisioner(storage, bindings, registration, api,
                new WorkspaceCsiResourceGuard(api, "cluster", registration, protection), IMAGE, COMMAND, timeout, artifacts, transport);
    }

    // 【補足】偽の Kubernetes API。
    // - コンストラクタ: PVC/PV/Namespace/保護ポリシー/Binding/Node の正常な一式を objects に入れる。
    // - create(): 呼び出し回数を数え、UID を付与。Pod なら nodeName と Running・Ready のステータスを付け、
    //   changeCreatedPod フックで「API サーバー側での改変」を再現できる。
    //   loseReply に指定したリソースは保存したうえで失敗応答を返す（作成されたか不明な状況）。
    //   secretReply が設定されていれば Secret 作成の応答をその Future に委ねる（遅延の再現）。
    // - get(): Pod の読み取りごとに observePod フックを実行する（Ready への遷移などを再現）。
    private final class Api implements KubernetesRuntimeClient {
        private final Map<String, Map<String, Object>> objects = new LinkedHashMap<>();
        private int creates;
        private String loseReply;
        private Consumer<Map<String, Object>> changeCreatedPod = ignored -> {};
        private Consumer<Map<String, Object>> observePod = ignored -> {};
        private CompletableFuture<Map<String, Object>> secretReply;

        private Api() {
            objects.put("persistentvolumeclaims", object("PersistentVolumeClaim", "claim", "runtime", "pvc-uid",
                    Map.of("volumeName", "volume", "volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod")), Map.of("phase", "Bound")));
            objects.put("persistentvolumes", object("PersistentVolume", "volume", null, "pv-uid",
                    Map.of("volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod"),
                            "claimRef", Map.of("apiVersion", "v1", "kind", "PersistentVolumeClaim", "name", "claim", "namespace", "runtime", "uid", "pvc-uid"),
                            "csi", Map.of("driver", registration.driver(), "volumeHandle", "handle", "fsType", "ext4")), Map.of("phase", "Bound")));
            var namespace = object("Namespace", "runtime", null, UID, Map.of(), Map.of("phase", "Active"));
            nested(namespace, "metadata").put("labels", Map.of("pod-security.kubernetes.io/enforce", "restricted", "pod-security.kubernetes.io/enforce-version", "v1.36"));
            objects.put("namespaces", namespace);
            var policy = copy(WorkspaceCsiResourceGuard.policy(registration, "protect"));
            nested(policy, "metadata").putAll(Map.of("uid", UID, "generation", 1, "resourceVersion", "1"));
            policy.put("status", Map.of("observedGeneration", 1, "typeChecking", Map.of()));
            objects.put("validatingadmissionpolicies", policy);
            var binding = copy(WorkspaceCsiResourceGuard.binding("protect", "protect-binding"));
            nested(binding, "metadata").putAll(Map.of("uid", UID, "generation", 1, "resourceVersion", "1"));
            objects.put("validatingadmissionpolicybindings", binding);
            objects.put("nodes", object("Node", "node", null, UID, Map.of(), Map.of("conditions", List.of(Map.of("type", "Ready", "status", "True")))));
        }

        @Override
        public CompletionStage<Map<String, Object>> get(String resource, String namespace, String name) {
            if (resource.equals("pods") && objects.get(resource) != null) {
                observePod.accept(objects.get(resource));
            }
            return CompletableFuture.completedFuture(objects.get(resource));
        }

        @Override
        public CompletionStage<Map<String, Object>> getCluster(String resource, String name) {
            return CompletableFuture.completedFuture(objects.get(resource));
        }

        @Override
        public CompletionStage<Map<String, Object>> create(String resource, String namespace, Map<String, Object> body) {
            creates++;
            var value = copy(body);
            nested(value, "metadata").put("uid", UID);
            if (resource.equals("pods")) {
                nested(value, "spec").put("nodeName", "node");
                value.put("status", copy(Map.of("phase", "Running", "podIP", "10.4.0.8", "containerStatuses", List.of(Map.of(
                        "name", "runtime", "restartCount", 0, "ready", true, "state", Map.of("running", Map.of("startedAt", "2026-10-03T00:00:00Z")),
                        "containerID", "containerd://" + "b".repeat(64), "imageID", "sha256:" + "d".repeat(64))))));
            }
            if (resource.equals("pods")) {
                changeCreatedPod.accept(value);
            }
            objects.put(resource, value);
            if (resource.equals(loseReply)) {
                return CompletableFuture.failedFuture(new RuntimeBrokerException(503, "lost", "lost", true));
            }
            if (resource.equals("secrets") && secretReply != null) {
                return secretReply;
            }
            return CompletableFuture.completedFuture(value);
        }

        private Map<String, Object> containerStatus() {
            return WorkspaceCsiRuntimeIdentity.map(((List<?>) nested(objects.get("pods"), "status").get("containerStatuses")).getFirst());
        }
    }

    private static Map<String, Object> object(String kind, String name, String namespace, String uid, Map<String, Object> spec, Map<String, Object> status) {
        var metadata = new LinkedHashMap<String, Object>(Map.of("name", name, "uid", uid, "resourceVersion", "1"));
        if (namespace != null) {
            metadata.put("namespace", namespace);
        }
        return copy(Map.of("apiVersion", "v1", "kind", kind, "metadata", metadata, "spec", spec, "status", status));
    }

    private static Map<String, Object> copy(Map<String, Object> value) {
        return new ObjectMapper().convertValue(value, new TypeReference<>() { });
    }

    private static Map<String, Object> nested(Map<String, Object> value, String field) {
        return WorkspaceCsiRuntimeIdentity.map(value.get(field));
    }

    private static <T> T join(CompletionStage<T> result) {
        return result.toCompletableFuture().join();
    }

    // 【補足】非同期処理が RuntimeBrokerException を原因として失敗することを確認するヘルパー。
    private static void refused(CompletionStage<?> result) {
        assertThatThrownBy(() -> join(result)).hasCauseInstanceOf(RuntimeBrokerException.class);
    }
}
