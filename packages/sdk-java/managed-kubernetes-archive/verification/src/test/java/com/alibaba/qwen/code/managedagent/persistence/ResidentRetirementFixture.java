package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties;
import com.alibaba.qwen.code.managedagent.config.ManagedAgentProperties.RuntimeBroker.ResidentWorkspace;
import com.alibaba.qwen.code.managedagent.contracts.event.CommittedEventPublisher;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionCreationCommand;
import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.adapter.security.AesGcmSecretProtector;
import com.alibaba.qwen.code.runtimebroker.managedschema.ManagedSchema;
import com.alibaba.qwen.code.runtimebroker.persistence.JdbcRuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes.KubernetesHttpRuntimeClient;
import com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes.WorkspaceCsiResourceGuard;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;

import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.digest;
import static com.alibaba.qwen.code.runtimebroker.WorkspaceCsiRuntimeIdentity.map;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

// 【補足】このファイルの役割: 常駐ワークスペース（Resident Workspace）の退役・回収テスト用の共通フィクスチャ。
// コンストラクタで DB スキーマ初期化・ワークスペース登録・CSI ストレージ登録を行い、
// ready() で「ランタイムが稼働中で、ストレージが予約済み、Pod/Node が Running」という状態を作る。
// Kubernetes API は KubernetesHttpRuntimeClient を Mockito でモック化し、objects マップ
// （リソース種別名 → JSON 相当の Map）をメモリ上の疑似クラスタとして読み書きする。
// 主な利用元: ResidentWorkspaceGraceDeadlineTest、ResidentWorkspaceRetirementStoreTest、
// ResidentWorkspaceRetirementMainMySqlIT、ResidentWorkspaceReclamationProcessMySqlIT など。
public final class ResidentRetirementFixture {
    private static final String UID = "11111111-1111-4111-8111-111111111111";
    private static final ObjectMapper JSON = new ObjectMapper();
    public final DataSource source;
    public final ManagedSchemaJdbcTemplate jdbc;
    public final DataSourceTransactionManager manager;
    public final JdbcRuntimeBindingRepository bindings;
    public final WorkspaceCsiReservationStore storage;
    public final ResidentWorkspace mapping;
    public final ResidentWorkspaceRetirementStore.Request request;
    public final RuntimeProvisionRequest runtimeRequest;
    // 【補足】疑似 Kubernetes クラスタ。キーは "pods" / "nodes" / "leases" / "persistentvolumes" などのリソース名。
    // テストからこの Map を直接書き換えることで、API が返す状態を自由に変えられる。
    public final Map<String, Map<String, Object>> objects = new LinkedHashMap<>();
    // 【補足】VolumeAttachment（ボリュームがノードにアタッチされていることを示すリソース）の一覧。
    public final List<Map<String, Object>> attachments = new java.util.ArrayList<>();
    public RuntimeBindingRecord original;
    private final ManagedAgentProperties properties = new ManagedAgentProperties();

    public ResidentRetirementFixture(DataSource source) {
        this(source, "workspace");
    }

    public ResidentRetirementFixture(DataSource source, String workspaceId) {
        this.source = source;
        ManagedSchema.initialize(source);
        jdbc = new ManagedSchemaJdbcTemplate(source);
        manager = new DataSourceTransactionManager(source);
        bindings = new JdbcRuntimeBindingRepository(source, new AesGcmSecretProtector("test", new byte[32]));
        mapping = new ResidentWorkspace(workspaceId, 1,
                new WorkspaceCsiRegistration("tenant", "storage", "cluster", "runtime", "claim", "pvc-uid",
                        "volume", "pv-uid", "diskplugin.csi.alibabacloud.com", "handle", "backend", "serial", "/workspace", 1),
                new com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity(UID, "protect", UID, 1, "protect-binding", UID, 1),
                "worker@sha256:" + "a".repeat(64), List.of("node", "/worker/cli.js"), List.of());
        properties.getHarness().setWorkspaceFilesEnabled(true);
        properties.getRuntimeBroker().setResidentWorkspaces(List.of(mapping));
        request = new ResidentWorkspaceRetirementStore.Request("tenant", workspaceId, 1, "owner", UUID.randomUUID().toString());
        runtimeRequest = new RuntimeProvisionRequest(ResidentWorkspaces.scope(mapping), null, "kubernetes-workspace", "storage");
        storage = new WorkspaceCsiReservationStore(jdbc, manager, JSON);
        storage.register(mapping.registration());
        jdbc.update("INSERT INTO ma_workspace (tenant_id, workspace_id, workspace_generation, storage_id, display_name,"
                + " config_ref, policy_ref, state) VALUES ('tenant', ?, 1, 'storage', 'resident', ?, ?, 'ACTIVE')",
                workspaceId, WorkspaceExecutionProfile.CONFIG_REF, WorkspaceExecutionProfile.POLICY_REF);
        jdbc.update("INSERT INTO ma_workspace_access (tenant_id, workspace_id, actor_id, role)"
                + " VALUES ('tenant', ?, ?, 'OWNER')", workspaceId, ManagedWorkspaceRegistry.actorKey("tenant", "owner"));
    }

    // 【補足】テスト対象の退役ストア。呼ぶたびに新しいインスタンスを作るが、DB 上の状態は共有される。
    public ResidentWorkspaceRetirementStore store() {
        return new ResidentWorkspaceRetirementStore(jdbc, manager, bindings, List.of(mapping), JSON);
    }

    // 【補足】このワークスペース上に通常のセッションを 1 件作成する（冪等キー key 付き）。
    // 退役中に新規セッション作成が拒否されるか、などを確認するテストで使う。
    public StoreModels.Admission create(String key) {
        var store = com.alibaba.qwen.code.managedagent.VerificationFixtures.managedAgentStore(jdbc, JSON, Clock.systemUTC(), mock(CommittedEventPublisher.class),
                new JdbcManagedWorkspaceRegistry(jdbc), properties, new com.alibaba.qwen.code.managedagent.harness.SdkHarnessRules());
        return new TransactionTemplate(manager).execute(status -> store.insertWorkspaceSessionCommand(SessionCreationCommand.builder()
                .tenantId("tenant")
                .actorId("owner")
                .idempotencyKey(key)
                .requestDigest("digest-" + key)
                .agentId("qwen-code")
                .title("Session")
                .selection(new WorkspaceSelection(mapping.workspaceId(), "."))
                .build()));
    }

    // 【補足】稼働中ランタイムの状態を作る（2 回目以降は同じ結果を返す）。手順:
    // 1. runtime binding（セッションとランタイムの結び付け）を作成し、"setup" 操作を claim（排他取得）する。
    // 2. CSI ストレージを予約（reserve）する。
    // 3. ストレージ情報（tuple）・配置情報（placement）・保護ポリシー（protection）・Pod spec から
    //    ランタイムの識別情報（identity）を組み立て、ダイジェストを付けて binding に attestation（証明）として保存する。
    // 4. "setup" 操作を解放し、識別情報が整合しているか verify する。
    // 5. 疑似クラスタに Running 状態の Pod と Ready の Node、関連リソースを登録する。
    public RuntimeBindingRecord ready() {
        if (original != null) {
            return original;
        }
        var created = bindings.findOrCreate(runtimeRequest);
        var claimed = bindings.claimOperation(created.getBindingId(), "setup", Duration.ofMinutes(5));
        var reserved = storage.reserve(mapping.registration(), bindings, claimed, UUID.randomUUID().toString());
        var seed = claimed.getProvisionSeed();
        var registration = mapping.registration();
        var tuple = new LinkedHashMap<String, Object>();
        tuple.putAll(Map.of("clusterDomain", registration.clusterDomain(), "namespace", registration.namespace(),
                "backendDomain", registration.backendDomain(), "driver", registration.driver(), "volumeHandle", registration.volumeHandle(),
                "diskSerial", registration.diskSerial(), "physicalKey", registration.physicalKey(), "pvcUid", registration.pvcUid(),
                "pvUid", registration.pvUid(), "registrationRevision", "1"));
        tuple.putAll(Map.of("reservationId", reserved.reservationId(), "reservationRevision", Long.toString(reserved.revision())));
        String name = WorkspaceCsiRuntimeIdentity.name(seed);
        String podUid = "workspace".equals(mapping.workspaceId()) ? UID
                : UUID.nameUUIDFromBytes(mapping.workspaceId().getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
        var placement = new LinkedHashMap<String, Object>();
        placement.putAll(Map.of("clusterDomain", "cluster", "namespace", "runtime", "namespaceUid", UID,
                "podName", name, "podUid", podUid, "nodeName", "node-a", "nodeUid", UID));
        // 【補足】containerd のコンテナ ID 形式やイメージ ID は、形式を満たすダミー値（64 桁の固定文字）。
        placement.putAll(Map.of("containerName", "runtime", "containerId", "containerd://" + "b".repeat(64), // 【補足】containerd 形式のダミー ID
                "image", mapping.image(), "imageId", "sha256:" + "a".repeat(64), "podIp", "10.4.0.8",
                "secretName", name, "secretUid", UID));
        var protection = Map.<String, Object>of("namespaceUid", UID, "policyName", "protect", "policyUid", UID,
                "policyGeneration", "1", "bindingName", "protect-binding", "bindingUid", UID, "bindingGeneration", "1");
        var spec = Map.<String, Object>of("nodeName", "node-a", "restartPolicy", "Never", "containers",
                List.of(Map.of("name", "runtime", "image", mapping.image(), "command", mapping.command(), "volumeMounts",
                        List.of(Map.of("name", "workspace", "mountPath", "/workspace")))), "volumes",
                List.of(Map.of("name", "workspace", "persistentVolumeClaim", Map.of("claimName", "claim"))));
        var boot = WorkspaceCsiRuntimeIdentity.boot(runtimeRequest, seed, tuple);
        var identity = new LinkedHashMap<String, Object>();
        identity.putAll(Map.of("bindingId", claimed.getBindingId(), "runtimeGeneration", "1",
                "context", WorkspaceCsiRuntimeIdentity.context(boot), "storage", tuple, "placement", placement,
                "protection", protection, "artifacts", List.of(), "bootDigest", digest(boot), "podSpecDigest", digest(spec),
                "mount", Map.of("mountId", "9", "device", "259:1", "source", "/dev/nvme1n1", "diskSerial", "serial",
                        "rootDevice", "66305", "rootInode", "2")));
        identity.put("identity", digest(identity));
        var attested = bindings.compareAndSet(claimed, claimed.withAttestation(WorkspaceCsiRuntimeIdentity.lease(seed, placement),
                new RuntimeResourceHandle("kubernetes-workspace", 1, identity), Instant.now(), Instant.now()));
        original = bindings.releaseOperation(attested.getBindingId(), "setup", attested.getOperationGeneration());
        WorkspaceCsiRuntimeIdentity.verify(original);
        objects.put("pods", object("Pod", name, "runtime", podUid, spec));
        objects.get("pods").put("status", copy(Map.of("phase", "Running", "podIP", "10.4.0.8", "containerStatuses",
                List.of(Map.of("name", "runtime", "containerID", placement.get("containerId"), "imageID", placement.get("imageId"),
                        "restartCount", 0, "ready", true, "state", Map.of("running", Map.of()))))));
        objects.put("nodes", object("Node", "node-a", null, UID, Map.of()));
        objects.get("nodes").put("status", copy(Map.of("conditions", List.of(Map.of("type", "Ready", "status", "True")))));
        resources();
        return original;
    }

    // 【補足】モックのうち、保護ポリシー検証や回収の基準値/受領記録を計算するメソッドだけは
    // 実装（real method）を呼ぶように設定する。純粋な計算ロジックはテストでも本物を使いたいため。
    public static KubernetesHttpRuntimeClient maintenanceMethods(KubernetesHttpRuntimeClient api) {
        org.mockito.Mockito.doCallRealMethod().when(api).verifyProtection(any(), any());
        org.mockito.Mockito.doCallRealMethod().when(api).reclamationBaseline(any(), any(), anyString(), any());
        org.mockito.Mockito.doCallRealMethod().when(api).reclamationReceipt(any(), any(), any(), any(), any());
        return api;
    }

    // 【補足】objects / attachments を参照して応答する Kubernetes API モックを作る。
    // patchPodFinalizers は JSON Patch の先頭 2 要素（uid と resourceVersion の test 操作）を検証し、
    // 一致しなければ 409 Conflict を返す（楽観的排他制御の再現）。一致すれば finalizer を更新し、
    // 削除中かつ finalizer が空になれば Pod を消す（実際の Kubernetes の挙動を模擬）。
    public KubernetesHttpRuntimeClient api() {
        var api = ResidentRetirementFixture.maintenanceMethods(mock(KubernetesHttpRuntimeClient.class));
        when(api.get(anyString(), anyString(), anyString())).thenAnswer(call ->
                CompletableFuture.completedFuture(objects.get(call.<String>getArgument(0))));
        when(api.getCluster(anyString(), anyString())).thenAnswer(call ->
                CompletableFuture.completedFuture(objects.get(call.<String>getArgument(0))));
        when(api.deletePod(anyString(), anyString(), any(byte[].class))).thenReturn(
                CompletableFuture.completedFuture(new KubernetesHttpRuntimeClient.DeleteResponse(200, new byte[0], true)));
        when(api.getNodeLease(anyString())).thenAnswer(call -> CompletableFuture.completedFuture(objects.get("leases")));
        when(api.listPersistentVolumes()).thenAnswer(call -> CompletableFuture.completedFuture(List.of(objects.get("persistentvolumes"))));
        when(api.listVolumeAttachments()).thenAnswer(call -> CompletableFuture.completedFuture(List.copyOf(attachments)));
        when(api.listPods(anyString())).thenAnswer(call -> CompletableFuture.completedFuture(objects.containsKey("pods")
                ? List.of(objects.get("pods")) : List.of()));
        when(api.patchPodFinalizers(anyString(), anyString(), any(byte[].class))).thenAnswer(call -> {
            var patch = JSON.readTree(call.<byte[]>getArgument(2));
            var finalizers = JSON.convertValue(patch.get(patch.size() - 1).get("value"), new TypeReference<List<String>>() { });
            var pod = objects.get("pods");
            var metadata = map(pod.get("metadata"));
            if (!patch.get(0).get("value").textValue().equals(metadata.get("uid"))
                    || !patch.get(1).get("value").textValue().equals(metadata.get("resourceVersion"))) {
                return CompletableFuture.completedFuture(new KubernetesHttpRuntimeClient.DeleteResponse(409, new byte[0], true));
            }
            metadata.put("finalizers", finalizers);
            metadata.put("resourceVersion", Long.toString(Long.parseLong((String) metadata.get("resourceVersion")) + 1));
            if (finalizers.isEmpty() && metadata.containsKey("deletionTimestamp")) {
                objects.remove("pods");
            }
            return CompletableFuture.completedFuture(new KubernetesHttpRuntimeClient.DeleteResponse(200, new byte[0], true));
        });
        return api;
    }

    // 【補足】回収前の状態を作る: ノードがボリュームを使用中・アタッチ中で、ノードの Lease も新しい（ノード生存中）。
    public void preparePlatform() {
        var now = Instant.now();
        String volume = "kubernetes.io/csi/" + mapping.registration().driver() + "^handle";
        objects.get("nodes").put("status", copy(Map.of("nodeInfo", Map.of("bootID", "boot-a"),
                "conditions", List.of(Map.of("type", "Ready", "status", "True", "lastHeartbeatTime", now.minusSeconds(10).toString())),
                "volumesInUse", List.of(volume), "volumesAttached", List.of(Map.of("name", volume)))));
        objects.put("leases", object("Lease", "node-a", "kube-node-lease", "lease-uid", Map.of("holderIdentity", "node-a",
                "leaseDurationSeconds", 40, "renewTime", now.minusSeconds(2).toString())));
        map(objects.get("leases").get("metadata")).put("ownerReferences", List.of(Map.of("apiVersion", "v1", "kind", "Node", "name", "node-a", "uid", UID)));
        var attachment = object("VolumeAttachment", "attachment", null, "attachment-uid", Map.of("attacher", mapping.registration().driver(),
                "source", Map.of("persistentVolumeName", "volume"), "nodeName", "node-a"));
        attachment.put("status", Map.of("attached", true));
        attachments.add(attachment);
    }

    // 【補足】後始末完了後の状態を作る: Pod は削除中かつコンテナ終了済み（Failed / exitCode 143 = SIGTERM）、
    // ノードはボリュームを使っておらずアタッチもなし、Lease は最近更新済み。
    public void completePlatform() {
        var now = Instant.now();
        var pod = objects.get("pods");
        map(pod.get("metadata")).put("deletionTimestamp", now.minusSeconds(3).toString());
        var status = map(pod.get("status"));
        status.put("phase", "Failed");
        var container = map(((List<?>) status.get("containerStatuses")).getFirst());
        container.put("ready", false);
        container.put("state", Map.of("terminated", Map.of("containerID", container.get("containerID"),
                "finishedAt", now.minusSeconds(2).toString(), "reason", "Error", "exitCode", 143)));
        var nodeStatus = map(objects.get("nodes").get("status"));
        nodeStatus.put("volumesInUse", List.of());
        nodeStatus.put("volumesAttached", List.of());
        nodeStatus.put("conditions", List.of(Map.of("type", "Ready", "status", "True", "lastHeartbeatTime", now.minusSeconds(1).toString())));
        map(objects.get("nodes").get("metadata")).put("resourceVersion", "20");
        map(objects.get("leases").get("metadata")).put("resourceVersion", "20");
        map(objects.get("leases").get("spec")).put("renewTime", now.minusSeconds(1).toString());
        attachments.clear();
    }

    public void resourceVersion(String version) {
        map(objects.get("pods").get("metadata")).put("resourceVersion", version);
    }

    // 【補足】記録された Pod 削除試行（POD_DELETE_ATTEMPT）の一覧を DB から読む。
    public List<Map<String, Object>> attempts() {
        return jdbc.query("SELECT * FROM ma_operation_work WHERE work_kind = 'POD_DELETE_ATTEMPT' ORDER BY target_key",
                (row, index) -> WorkspaceOperations.work(row));
    }

    // 【補足】PVC/PV/Namespace と、CSI ボリュームを保護する ValidatingAdmissionPolicy とそのバインディングを
    // 疑似クラスタに登録する。Namespace には Pod Security の restricted ラベルを付けている。
    private void resources() {
        var registration = mapping.registration();
        objects.put("persistentvolumeclaims", object("PersistentVolumeClaim", "claim", "runtime", "pvc-uid",
                Map.of("volumeName", "volume", "volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod"))));
        objects.put("persistentvolumes", object("PersistentVolume", "volume", null, "pv-uid",
                Map.of("volumeMode", "Filesystem", "accessModes", List.of("ReadWriteOncePod"),
                        "claimRef", Map.of("apiVersion", "v1", "kind", "PersistentVolumeClaim", "name", "claim", "namespace", "runtime", "uid", "pvc-uid"),
                        "csi", Map.of("driver", registration.driver(), "volumeHandle", "handle", "fsType", "ext4"))));
        objects.put("namespaces", object("Namespace", "runtime", null, UID, Map.of()));
        map(objects.get("namespaces").get("metadata")).put("labels", Map.of("pod-security.kubernetes.io/enforce", "restricted",
                "pod-security.kubernetes.io/enforce-version", "v1.36"));
        objects.get("namespaces").put("status", Map.of("phase", "Active"));
        var policy = copy(WorkspaceCsiResourceGuard.policy(registration, "protect"));
        map(policy.get("metadata")).putAll(Map.of("uid", UID, "generation", 1, "resourceVersion", "12"));
        policy.put("status", Map.of("observedGeneration", 1, "typeChecking", Map.of()));
        objects.put("validatingadmissionpolicies", policy);
        var binding = copy(WorkspaceCsiResourceGuard.binding("protect", "protect-binding"));
        map(binding.get("metadata")).putAll(Map.of("uid", UID, "generation", 1, "resourceVersion", "13"));
        objects.put("validatingadmissionpolicybindings", binding);
    }

    private static Map<String, Object> object(String kind, String name, String namespace, String uid, Map<String, Object> spec) {
        var metadata = new LinkedHashMap<String, Object>(Map.of("name", name, "uid", uid, "resourceVersion", "10"));
        if (namespace != null) {
            metadata.put("namespace", namespace);
        }
        return copy(Map.of("apiVersion", "v1", "kind", kind, "metadata", metadata, "spec", spec, "status", Map.of("phase", "Bound")));
    }

    // 【補足】Map.of() は不変（immutable）なので、Jackson で変換し直して変更可能な Map にする（ディープコピー）。
    private static Map<String, Object> copy(Map<String, Object> value) {
        return JSON.convertValue(value, new TypeReference<>() { });
    }
}
