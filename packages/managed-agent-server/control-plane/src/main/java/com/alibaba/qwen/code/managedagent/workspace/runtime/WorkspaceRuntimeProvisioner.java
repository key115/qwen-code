package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeDrainReceipt;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeObservation;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionRequest;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisionSeed;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeResourceHandle;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: ワーカー（ツールを実行するプロセス）を起動・停止する RuntimeProvisioner を包む
// デコレーター（Decorator パターン: 同じインターフェースを実装し、大半の処理は delegate へそのまま委譲する）。
// Workspace（管理されたストレージ）を使うセッション向けに、次の安全確認を追加する:
// - createRequest: 要求に Workspace のストレージ ID を書き込む
// - provision / ensureResource: 起動直前に、セッションと Workspace・ストレージの対応が今も有効か確認（requireReady）
// - stopDrained: ストレージをまだ使っている実行が残っていれば停止を拒否
// - recoverResources: 失われたワーカーのストレージ保持を解放
// 生成元: server の config/runtime/EmbeddedRuntimeBroker.java（Workspace Runtime がある構成のみ）。
// 対になる通信側のデコレーターは同じパッケージの WorkspaceRuntimeTransport。
public final class WorkspaceRuntimeProvisioner implements RuntimeProvisioner {
    private final RuntimeProvisioner delegate;
    private final WorkspaceRuntimeResolver resolver;
    private final WorkspaceExecutionStore executionStore;
    private final RuntimeBindingRepository bindings;

    public WorkspaceRuntimeProvisioner(RuntimeProvisioner delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore executionStore) {
        this(delegate, resolver, executionStore, null);
    }

    public WorkspaceRuntimeProvisioner(RuntimeProvisioner delegate, WorkspaceRuntimeResolver resolver,
            WorkspaceExecutionStore executionStore, RuntimeBindingRepository bindings) {
        this.bindings = bindings;
        this.delegate = delegate;
        this.resolver = resolver;
        this.executionStore = executionStore;
    }

    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey) {
        return createRequest(scope, isolationKey, isolationKey);
    }

    // 【補足】ワーカー起動要求を作る。capabilityDigest（ワーカーの機能の指紋）が Workspace 実行用でなければ
    // 通常のプロビジョナーにそのまま任せる。Workspace 実行用なら、セッションから解決し直したスコープが
    // 渡された scope と一致することを確認し（ずれていれば使用不可）、要求にストレージ ID を付けて返す。
    @Override
    public RuntimeProvisionRequest createRequest(RuntimeScope scope, String isolationKey, String harnessSessionId) {
        if (!WorkspaceExecutionProfile.admitsCapabilityDigest(scope.getCapabilityDigest())) {
            return delegate.createRequest(scope, isolationKey);
        }
        var resolved = resolver.resolve(harnessSessionId, scope.getLifecycleAuthority());
        if (!resolved.scope().equals(scope)) {
            throw WorkspaceExecutionStore.unavailable();
        }
        var selected = delegate.createRequest(scope, isolationKey);
        return new RuntimeProvisionRequest(scope, isolationKey, selected.getProvisionerKind(), resolved.binding().getStorageId());
    }

    @Override
    public String kind() {
        return delegate.kind();
    }

    @Override
    public boolean supportsKind(String kind) {
        return delegate.supportsKind(kind);
    }

    @Override
    public void reserveResource(RuntimeBindingRecord binding) {
        delegate.reserveResource(binding);
    }

    @Override
    public RuntimeProvisioner drainProvisioner(RuntimeBindingRecord binding) {
        // The Broker already holds the drain fence and uses the saved boot identity.
        // Broker はすでに排出処理のフェンスを保持し、保存済みの起動識別情報を使う。
        return delegate.drainProvisioner(binding);
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request) {
        requireReady(request);
        return delegate.provision(request);
    }

    @Override
    public CompletionStage<RuntimeLease> provision(RuntimeProvisionRequest request, RuntimeProvisionSeed seed) {
        requireReady(request);
        return delegate.provision(request, seed);
    }

    @Override
    public CompletionStage<RuntimeResourceHandle> ensureResource(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle knownHandle) {
        requireReady(request);
        return delegate.ensureResource(request, seed, knownHandle);
    }

    // 【補足】ワーカー起動直前の確認。管理されたコンテキストでない、または検証付き回復が無効なら何もしない。
    // - isolationKey（所有セッション ID）がある: セッションを解決し直し、記録済みのスコープ・ストレージ ID と一致するか
    // - 無い（Workspace 単位で共有するワーカー）: Workspace とストレージのマウント対応が最新か
    // 不一致なら起動しない（古い情報で別のストレージをマウントしてしまうのを防ぐ）。
    private void requireReady(RuntimeProvisionRequest request) {
        if (!request.isManagedContext() || !executionStore.verifiedRecoveryEnabled()) {
            return;
        }
        if (request.getIsolationKey() != null) {
            var resolved = resolver.resolve(request.getIsolationKey(), request.getScope().getLifecycleAuthority());
            if (!WorkspaceRuntimeResolver.matchesRecordedScope(resolved.scope(), request.getScope())
                    || !resolved.binding().getStorageId().equals(request.getStorageId())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return;
        }
        // A shared (Workspace-isolated) request has no owning Session: the
        // workspace/storage mount mapping itself must still be current.
        // 共有要求（Workspace 単位の分離）には所有 Session がない。Workspace とストレージのマウント対応
        // 自体が今も有効である必要がある。
        resolver.requireMountCurrent(request.getScope(), request.getStorageId());
    }

    @Override
    public CompletionStage<RuntimeObservation> reconcile(RuntimeProvisionRequest request,
            RuntimeProvisionSeed seed, RuntimeResourceHandle handle, RuntimeLease lastLease) {
        return delegate.reconcile(request, seed, handle, lastLease);
    }

    @Override
    public boolean supportsDrainedStop() {
        return delegate.supportsDrainedStop();
    }

    @Override
    public boolean supportsDrainedStopKind(String kind) {
        return delegate.supportsDrainedStopKind(kind);
    }

    @Override
    public boolean supportsDrainedStop(RuntimeBindingRecord binding) {
        return delegate.supportsDrainedStop(binding);
    }

    // 【補足】ドレイン（新規受付停止）済みのワーカーを止める前に、ストレージの利用者が残っていないかを確認する。
    // 要求の種類で確認方法が変わる（三項演算子の入れ子）:
    // - 外部 Workspace: バインディングリポジトリがあり、canStopExternalDrained が true であること
    // - 管理されたコンテキスト: canStopDrained が true であること（未確定のツール実行が無い等）
    // - それ以外: hasHolder（ストレージ利用者）がいないこと
    // 条件を満たさなければ 409 workspace_close_execution_unsettled で停止しない。
    @Override
    public CompletionStage<RuntimeDrainReceipt> stopDrained(RuntimeBindingRecord binding) {
        boolean external = WorkspaceExecutionProfile
                .isExternalWorkspaceRequest(binding.getRequest());
        if (external ? bindings == null || !executionStore.canStopExternalDrained(binding, bindings)
                : binding.getRequest().isManagedContext() ? !executionStore.canStopDrained(binding)
                        : executionStore.hasHolder(binding)) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(
                    409, "workspace_close_execution_unsettled", "Original Workspace holder remains.", false));
        }
        return delegate.stopDrained(binding);
    }

    @Override
    public boolean supportsStartupRecovery(RuntimeResourceHandle handle) {
        return delegate.supportsStartupRecovery(handle);
    }

    // 【補足】管理されたコンテキストのワーカーが失われた場合は、プロセスの後始末ではなく
    // ストレージの保持を解放するだけで完了とする（releaseLost）。それ以外は通常のプロビジョナーに任せる。
    @Override
    public CompletionStage<Void> recoverResources(RuntimeBindingRecord binding) {
        if (!binding.getRequest().isManagedContext()) {
            return delegate.recoverResources(binding);
        }
        executionStore.releaseLost(binding);
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public CompletionStage<Void> confirm(RuntimeProvisionRequest request, RuntimeLease lease) {
        return delegate.confirm(request, lease);
    }

    @Override
    public boolean canRetryFailedConfirm(RuntimeLease lease) {
        return delegate.canRetryFailedConfirm(lease);
    }

    @Override
    public CompletionStage<Void> release(RuntimeProvisionRequest request, RuntimeLease lease) {
        return delegate.release(request, lease);
    }

    @Override
    public boolean isUsable(RuntimeLease lease) {
        return delegate.isUsable(lease);
    }

    @Override
    public void close() {
        delegate.close();
    }
}
