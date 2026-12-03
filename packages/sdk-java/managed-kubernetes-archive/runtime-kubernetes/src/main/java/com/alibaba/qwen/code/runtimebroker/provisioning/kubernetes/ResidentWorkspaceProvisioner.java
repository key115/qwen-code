package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.contracts.workspace.ResidentWorkspaceCatalog;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings.RuntimeBroker.ResidentWorkspace;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;

import java.net.URI;
import java.nio.file.Path;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: 設定に列挙された複数の常駐ワークスペース（Resident Workspace）それぞれについて
// WorkspaceCsiRuntimeProvisioner を 1 つずつ作り、リクエストのスコープ（テナント等）に応じて
// 適切なプロビジョナーへ処理を振り分ける「ルーター」役の RuntimeProvisioner。
// KubernetesRuntimeProviderFactory.create() から生成され、Runtime Broker がランタイム（Pod）の
// 予約・払い出し（provision）・照合（reconcile）・確認（confirm）に使う。
// 常駐ワークスペースは解放（release）を許さず、release() は常に失敗を返す（退役は専用の保守コマンドで行う）。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class ResidentWorkspaceProvisioner implements RuntimeProvisioner {
    private final ResidentWorkspaceCatalog residents;
    private final Map<ResidentWorkspace, WorkspaceCsiRuntimeProvisioner> providers = new LinkedHashMap<>();

    public ResidentWorkspaceProvisioner(ManagedAgentSettings properties, WorkspaceCsiReservations storage,
            RuntimeBindingRepository bindings) {
        var config = properties.getRuntimeBroker();
        residents = new ResidentWorkspaceCatalog(config.getResidentWorkspaces());
        if (config.getResidentWorkspaces().isEmpty() || !"workspace".equals(config.getIsolationClass())
                || config.isTrustedLocalRebootRecovery() || config.isVerifiedWorkspaceRecoveryEnabled()
                || config.isChildWorkspacesEnabled() || !config.getWorkspaceMounts().isEmpty()
                || !properties.getHarness().isWorkspaceFilesEnabled() || properties.getHarness().isWorkspaceShellEnabled()
                || config.getResidentKubernetesApiUrl().isBlank() || config.getResidentKubernetesTokenFile().isBlank()
                || config.getResidentKubernetesCaFile().isBlank() || !storage.usesSameDataSource(bindings)) {
            throw new IllegalStateException("Resident Workspace requires exclusive CSI/files configuration");
        }
        // 【補足】全ワークスペースで共有する Kubernetes API クライアントを作り、ワークスペースごとに
        // CSI 登録の存在確認 → リソースガード作成 → プロビジョナー作成を行う（起動タイムアウトは 30 秒）。
        // 途中で失敗したら、それまでに作ったプロビジョナーをすべて close() してから例外を再送出する
        // （close 中の例外は addSuppressed で元の例外に添付し、原因が失われないようにする）。
        var api = new KubernetesHttpRuntimeClient(URI.create(config.getResidentKubernetesApiUrl()),
                Path.of(config.getResidentKubernetesTokenFile()), Path.of(config.getResidentKubernetesCaFile()));
        try {
            for (var selected : config.getResidentWorkspaces()) {
                storage.requireRegistration(selected);
                var guard = new WorkspaceCsiResourceGuard(api, selected.registration().clusterDomain(),
                        selected.registration(), selected.protection());
                providers.put(selected, new WorkspaceCsiRuntimeProvisioner(storage, bindings, selected.registration(),
                        api, guard, selected.image(), selected.command(), Duration.ofSeconds(30), selected.artifacts()));
            }
        } catch (RuntimeException | Error failure) {
            providers.values().forEach(provider -> {
                try {
                    provider.close();
                } catch (RuntimeException cleanup) {
                    failure.addSuppressed(cleanup);
                }
            });
            throw failure;
        }
    }

    // 【補足】リクエストのスコープから担当ワークスペースを引き、隔離キーが無いこと・ストレージ ID と
    // プロビジョナー種別が一致することを確認してから、対応するプロビジョナーを返す。
    private WorkspaceCsiRuntimeProvisioner selected(RuntimeProvisionRequest request) {
        var mapping = residents.require(request.getScope());
        if (request.getIsolationKey() != null || !mapping.registration().storageId().equals(request.getStorageId())
                || !kind().equals(request.getProvisionerKind())) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return providers.get(mapping);
    }

    @Override
    public String kind() { return WorkspaceCsiReservations.PROVISIONER_KIND; }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        var mapping = residents.require(scope);
        if (isolationKey != null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        return new RuntimeProvisionRequest(scope, null, kind(), mapping.registration().storageId());
    }

    @Override
    public void reserveResource(RuntimeBindingRecord binding) { selected(binding.getRequest()).reserveResource(binding); }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) { return selected(request).provision(request); }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        return selected(request).provision(request, seed);
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle) { return selected(request).ensureResource(request, seed, handle); }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request, RuntimeProvisionSeed seed,
            RuntimeResourceHandle handle, RuntimeLease lease) { return selected(request).reconcile(request, seed, handle, lease); }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) { return selected(request).confirm(request, lease); }

    @Override
    public boolean isUsable(RuntimeLease lease) { return providers.values().stream().anyMatch(value -> value.isUsable(lease)); }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return providers.values().stream().anyMatch(value -> value.supportsStartupRecovery(handle));
    }

    @Override
    // 【補足】CompletionStage は Java の非同期処理の結果（JavaScript の Promise に相当）。ここでは即座に失敗済みの結果を返す。
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        return CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable());
    }

    @Override
    public void close() { providers.values().forEach(WorkspaceCsiRuntimeProvisioner::close); }
}
