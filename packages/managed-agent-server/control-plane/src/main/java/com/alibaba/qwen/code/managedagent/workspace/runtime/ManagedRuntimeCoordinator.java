package com.alibaba.qwen.code.managedagent.workspace.runtime;

import com.alibaba.qwen.code.managedagent.contracts.extensions.ExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.extensions.ManagedExtensionPackages;
import com.alibaba.qwen.code.managedagent.contracts.session.SessionQueryStore;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ChildWorkspaceProvider;
import com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.managedagent.workspace.SshWorkspaceService;
import com.alibaba.qwen.code.runtimebroker.HarnessSessionResolver;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRecord;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerException;
import com.alibaba.qwen.code.runtimebroker.RuntimeBrokerOperations;
import com.alibaba.qwen.code.runtimebroker.RuntimeLease;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeScope;
import com.alibaba.qwen.code.runtimebroker.WorkspacePhysicalTransport;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.protocol.RuntimeProviderKinds;

import java.io.IOException;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.ConcurrentHashMap;

// 【補足】このファイルの役割: コントロールプレーン（セッション管理）と Runtime ブローカー（ツールを実行するワーカー
// プロセスを起動・管理する層）の間をつなぐ調整役。RuntimeWarmer インターフェースの実装。
// - 生成元: server の config/runtime/EmbeddedRuntimeBroker.java（コンストラクタと static の resolver() の両方を使う）。
// - 主な役割:
//   1. resolver(): セッション ID から「どの Workspace・どの分離単位でワーカーを動かすか」（RuntimeScope）を決める
//   2. warm() / drain(): ターン開始前のワーカー事前起動と、クローズ・削除時の新規受け入れ停止
//   3. Workspace クローズ系メソッド: RuntimeBrokerOperations への委譲
//   4. configureExtensions(): セッション開始時に拡張パッケージ（Extension）をワーカーへ配布・インストールする処理を登録
// - 呼び出し元（RuntimeWarmer として）: session の HarnessCoordinator、SessionLifecycleCoordinator など。
public final class ManagedRuntimeCoordinator implements RuntimeWarmer {
    private final RuntimeBrokerOperations service;
    private final SessionQueryStore store;
    private final WorkspaceRuntimeResolver workspaces;
    private final ChildWorkspaceProvider childWorkspaces;
    private final SshWorkspaceService ssh;
    private final RuntimeProvisioner primaryProvisioner;
    private final RuntimeBindingRepository extensionBindings;
    private final WorkspacePhysicalTransport extensionTransport;
    // 【補足】retired: DB の行が既に消えたセッション ID の集合（プロセス内だけ）。warm() で再起動を拒否するために使う。
    // ConcurrentHashMap.newKeySet() はスレッドセーフな Set（複数スレッドから同時に add/contains してよい）。
    private final Set<String> retired = ConcurrentHashMap.newKeySet();
    // 【補足】LIFECYCLE_FENCED: このいずれかの状態のセッションには、新しいターン（受け入れ）でワーカーを割り当てない。
    private static final Set<String> LIFECYCLE_FENCED = Set.of("CLOSING", "CLOSED", "ARCHIVING", "ARCHIVED", "DELETING", "DELETED");
    public ManagedRuntimeCoordinator(RuntimeBrokerOperations service, SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ChildWorkspaceProvider childWorkspaces,
            SshWorkspaceService ssh, RuntimeProvisioner primaryProvisioner, RuntimeBindingRepository extensionBindings,
            WorkspacePhysicalTransport extensionTransport) {
        this.service = service;
        this.store = store;
        this.workspaces = workspaces;
        this.childWorkspaces = childWorkspaces;
        this.ssh = ssh;
        this.primaryProvisioner = primaryProvisioner;
        this.extensionBindings = extensionBindings;
        this.extensionTransport = extensionTransport;
    }

    // 【補足】セッション ID → RuntimeScope（tenant・Workspace・世代・作業ディレクトリ・分離クラスなど、
    // ワーカーを起動・再利用する単位）を解決する HarnessSessionResolver を匿名クラスで作って返す。
    // EmbeddedRuntimeBroker が Runtime ブローカーに渡し、ブローカーはワーカーを割り当てるたびにこれを呼ぶ。
    // 分岐の概要（resolveScope）:
    // 1. セッションが DB に無い → 失敗（このサービスのセッションではない）
    // 2. セッションが Workspace に紐付く → WorkspaceRuntimeResolver で解決（受け入れ時は外部実行の可否も確認）。
    //    Workspace Runtime が無い構成なら 409 workspace_unavailable。
    // 3. Workspace に紐付かず、プロビジョナーが SSH → 使用不可（SSH は Workspace 必須）
    // 4. 受け入れ時（admission）でセッションが閉鎖/アーカイブ/削除系の状態 → 409 runtime_broker_session_closed
    // 5. それ以外 → 設定ファイルの固定 Workspace（workspaceId / workspaceCwd）で RuntimeScope を作る
    // 「admission」は新しいターンを受け入れるための解決、そうでない resolve は既存ワーカーの解放・照合のための解決。
    // authority はライフサイクル操作（クローズ等）の権限証明で、ある場合は外部実行の確認を省略する。
    public static HarnessSessionResolver resolver(SessionQueryStore store, WorkspaceRuntimeResolver workspaces,
            ManagedAgentSettings properties, String workspaceId, String workspaceCwd,
            WorkspaceExecutionStore workspaceExecutionStore) {
        var broker = properties.getRuntimeBroker();
        return new HarnessSessionResolver() {
            @Override
            public CompletionStage<RuntimeScope> resolve(String sessionId) {
                return resolveScope(sessionId, false, null);
            }

            @Override
            public CompletionStage<RuntimeScope> resolve(String sessionId,
                    RuntimeLifecycleAuthority authority) {
                return resolveScope(sessionId, false, authority);
            }

            @Override
            public CompletionStage<RuntimeScope> resolveAdmission(
                    String sessionId) {
                return resolveScope(sessionId, true, null);
            }

            @Override
            public CompletionStage<RuntimeScope> resolveAdmission(
                    String sessionId, RuntimeLifecycleAuthority authority) {
                return resolveScope(sessionId, true, authority);
            }

            // 【補足】セッションの tenant ID だけを返す。見つからなければ失敗した Future を返す
            // （CompletableFuture.failedFuture は JS の Promise.reject に相当）。
            @Override
            public CompletionStage<String> resolveTenant(String sessionId) {
                return store.findSessionById(sessionId)
                        .map(session -> CompletableFuture.completedFuture(
                                session.tenantId()))
                        .orElseGet(() -> CompletableFuture.failedFuture(
                                new IllegalArgumentException(
                                        "Session is not owned by this"
                                                + " service")));
            }

            // 【補足】Workspace セッションでは、スコープに加えて作業ディレクトリとコンテキストのリビジョンも返す
            // （ワーカー側がセッションのコンテキスト設定の版を確認できるようにするため）。それ以外は既定実装。
            @Override
            public CompletionStage<Capabilities> resolveCapabilities(String sessionId, RuntimeLifecycleAuthority authority) {
                SessionRecord session = store.findSessionById(sessionId).orElse(null);
                if (session != null && session.workspace() != null && workspaces != null) {
                    var resolved = workspaces.resolve(sessionId, authority);
                    return CompletableFuture.completedFuture(new Capabilities(resolved.scope(),
                            new WorkspaceContext(resolved.binding().getCwdRelative(), Long.toString(resolved.binding().getContextRevision()))));
                }
                return HarnessSessionResolver.super.resolveCapabilities(sessionId, authority);
            }

            private CompletionStage<RuntimeScope> resolveScope(
                    String sessionId, boolean admission,
                    RuntimeLifecycleAuthority authority) {
                SessionRecord session = store.findSessionById(sessionId)
                        .orElse(null);
                if (session == null) {
                    CompletableFuture<RuntimeScope> failed =
                            new CompletableFuture<>();
                    failed.completeExceptionally(new IllegalArgumentException(
                            "Session is not owned by this service"));
                    return failed;
                }
                if (session.workspace() != null) {
                    if (workspaces != null) {
                        if (admission && authority == null) {
                            workspaceExecutionStore.requireExternalExecution(session.workspace());
                        }
                        return CompletableFuture.completedFuture(workspaces.resolve(sessionId, authority).scope());
                    }
                    return CompletableFuture.failedFuture(
                            new RuntimeBrokerException(409,
                                    "workspace_unavailable",
                                    "Hosted Workspace execution is not available.",
                                    false));
                }
                if (RuntimeProviderKinds.SSH_PROCESS
                        .equals(broker.getProvisioner())) {
                    return CompletableFuture.failedFuture(
                            WorkspaceExecutionStore.unavailable());
                }
                // The durable row is the admission fence for closing/closed,
                // archived and deleted Sessions: unlike the in-process
                // retired set it survives restarts and never accumulates in
                // memory. Only the admission resolve fences: release and the
                // unknown-outcome reconcile run after a close and must still
                // resolve the scope to settle the binding.
                // 永続的な行で、閉鎖中・閉鎖済み・アーカイブ済み・削除済みの Session への新規受け入れを
                // 防ぐ。プロセス内の廃止集合と異なり、再起動をまたいで有効で、メモリに蓄積しない。
                // この制約を適用するのは受け入れ時の解決だけである。解放と結果不明時の照合は閉鎖後に動き、
                // バインディングを確定するために対象範囲を引き続き解決できなければならない。
                if (admission && LIFECYCLE_FENCED.contains(session.status())) {
                    return CompletableFuture.failedFuture(
                            new RuntimeBrokerException(409,
                                    "runtime_broker_session_closed",
                                    "Harness Session is closed.", false));
                }
                return CompletableFuture.completedFuture(new RuntimeScope(
                        session.tenantId(), workspaceId,
                        broker.getWorkspaceGeneration(),
                        workspaceCwd,
                        properties.getHarness().getCapabilityDigest(),
                        broker.getIsolationClass()));
            }
        };
    }

    @Override
    public boolean isEnabled() {
        return true;
    }

    // 【補足】ワーカー起動時の「拡張パッケージ準備」処理を extensionTransport に登録する。
    // 呼び出し元: EmbeddedRuntimeBroker.configureExtensions()（server の RuntimeBrokerConfiguration から）。
    // 登録した処理は、operation の "extensions"（セッションに選ばれた拡張の固定版 pin の一覧）について次を行う:
    // 1. pin を順番に解決し（packages.resolvePin）、マニフェスト（名前・版・対象プラットフォームなど）を集める
    // 2. パッケージのアーカイブをワーカーへインストールし（installExtensionPackage）、拡張ごとの設定値を集める
    //    ※ thenCompose で数珠つなぎにしているので、1 つずつ順番に実行される（並列ではない）
    // 3. 元の operation に settings・packageManifests・toolProfile を足したものを返す（ワーカーへ送られる）
    // resolved（解決済みパッケージ）は一時ファイル等を持つため、成功・失敗どちらでも必ず close() する。
    public void configureExtensions(ExtensionPackages packages) {
        extensionTransport.configureExtensionPreparation((binding, sessionId, operation) -> {
            String tenant = binding.getRequest().getScope().getTenantId();
            @SuppressWarnings("unchecked")
            var selected = (List<Map<String, Object>>) operation.get("extensions");
            CompletionStage<Map<String, Map<String, String>>> delivery =
                    CompletableFuture.completedFuture(new LinkedHashMap<>());
            Map<String, Object> manifests = new LinkedHashMap<>();
            for (var pin : selected) {
                delivery = delivery.thenCompose(settings -> {
                    var parsed = new ManagedExtensionPackages.Pin(
                            (String) pin.get("extensionId"), ((Number) pin.get("packageRevision")).longValue(),
                            (String) pin.get("packageDigest"), pin.get("settingsRevision") == null ? null
                            : ((Number) pin.get("settingsRevision")).longValue());
                    try {
                        var resolved = packages.resolvePin(tenant, binding.getRequest().getScope().getWorkspaceId(), parsed);
                        try {
                            var manifest = resolved.descriptor().manifest();
                            Map<String, Object> metadata = new LinkedHashMap<>(Map.of(
                                    "schemaVersion", manifest.schemaVersion(), "compilerVersion", manifest.compilerVersion(),
                                    "name", manifest.name(), "version", manifest.version(),
                                    "target", Map.of("platform", manifest.target().platform(), "arch", manifest.target().arch()),
                                    "components", manifest.components()));
                            if (manifest.sourceType() != null) {
                                metadata.put("sourceType", manifest.sourceType());
                                metadata.put("sourceRevision", manifest.sourceRevision());
                            }
                            manifests.put(parsed.extensionId(), metadata);
                            return installExtensionPackage(tenant, sessionId, binding, parsed.packageDigest(), resolved.archive())
                                    .whenComplete((ignored, error) -> resolved.close()).thenApply(ignored -> {
                                        settings.put(parsed.extensionId(), resolved.settings());
                                        return settings;
                                    });
                        } catch (RuntimeException error) {
                            resolved.close();
                            throw error;
                        }
                    } catch (IOException error) {
                        return CompletableFuture.failedFuture(error);
                    }
                });
            }
            return delivery.thenApply(settings -> {
                Map<String, Object> prepared = new LinkedHashMap<>(operation);
                prepared.put("settings", settings);
                prepared.put("packageManifests", manifests);
                prepared.put("toolProfile", store.requireSession(tenant, sessionId).toolProfile());
                return prepared;
            });
        });
    }

    // 【補足】拡張パッケージをワーカーへインストールする。インストール前後の 2 回、バインディング
    // （セッションとワーカーの割り当て記録）が期待どおりかを厳密に確認する:
    // - 前: 同じ ID・世代・要求内容・リースで READY、ドレイン要求なし、同じ tenant・Workspace・セッション専用（"session"）
    // - 後: インストール中にワーカーが差し替わったり停止要求が来たりしていないか
    // どれかが違えば workspace unavailable で失敗させる。別のワーカーや別セッションのワーカーに
    // 拡張を入れてしまう（他人のセッションに混ざる）事故を防ぐため。
    private CompletionStage<Map<String, Object>> installExtensionPackage(String tenantId,
            String sessionId, RuntimeBindingRecord expected, String digest, Path archive) {
        SessionRecord session = store.requireSession(tenantId, sessionId);
        var binding = extensionBindings.findById(expected.getBindingId());
        if (binding == null || binding.getGeneration() != expected.getGeneration()
                || !binding.getRequest().equals(expected.getRequest())
                || !Objects.equals(binding.getProvisionSeed(), expected.getProvisionSeed())
                || !sameExtensionLease(binding.getLease(), expected.getLease())
                || binding.getState() != RuntimeBindingRecord.State.READY
                || binding.isDrainRequested() || binding.getLease() == null || session.workspace() == null
                || !tenantId.equals(binding.getRequest().getScope().getTenantId())
                || !session.workspace().getWorkspaceId().equals(binding.getRequest().getScope().getWorkspaceId())
                || !"session".equals(binding.getRequest().getScope().getIsolationClass())
                || !sessionId.equals(binding.getRequest().getIsolationKey())) {
            return CompletableFuture.failedFuture(WorkspaceExecutionStore.unavailable());
        }
        return extensionTransport.installExtensionPackage(binding, digest, archive).thenApply(result -> {
            var current = extensionBindings.findById(expected.getBindingId());
            if (current == null || current.getGeneration() != binding.getGeneration()
                    || !current.getRequest().equals(binding.getRequest())
                    || !Objects.equals(current.getProvisionSeed(), binding.getProvisionSeed())
                    || current.getState() != RuntimeBindingRecord.State.READY
                    || current.isDrainRequested() || !sameExtensionLease(current.getLease(), binding.getLease())) {
                throw WorkspaceExecutionStore.unavailable();
            }
            return result;
        });
    }

    // 【補足】2 つのリース（ワーカーの使用権）が完全に同じものか。インスタンス ID・リース ID・世代（epoch）・
    // 接続先・トークンのすべてを比較する。どちらかが null なら false。
    private static boolean sameExtensionLease(RuntimeLease left, RuntimeLease right) {
        return left != null && right != null && left.getRuntimeInstanceId().equals(right.getRuntimeInstanceId())
                && left.getLeaseId().equals(right.getLeaseId()) && left.getEpoch() == right.getEpoch()
                && left.getEndpoint().equals(right.getEndpoint()) && left.getToken().equals(right.getToken());
    }

    // 【補足】ターン開始前にワーカーを事前起動する（HarnessCoordinator や SessionWorktreeService から呼ばれる）。
    // 行が消えた（retired）セッションは、ワーカーを新規に作ってしまわないよう 409 で失敗させる。
    @Override
    public CompletionStage<Void> warm(String sessionId) {
        if (retired.contains(sessionId)) {
            CompletableFuture<Void> failed = new CompletableFuture<>();
            failed.completeExceptionally(new RuntimeBrokerException(409,
                    "runtime_broker_session_closed",
                    "Harness Session is closed.", false));
            return failed;
        }
        return service.warm(sessionId).thenApply(ignored -> null);
    }

    @Override
    public CompletionStage<Void> drain(String sessionId) {
        // drain() runs while the row still reads CLOSING/DELETING; the
        // admission resolve fences every lifecycle status durably, so only
        // a vanished row needs the in-process entry.
        // drain() の実行中は行がまだ CLOSING／DELETING を示す。受け入れ時の解決では全ライフサイクル状態
        // を永続的に照合するため、プロセス内の項目が必要なのは行が消えた場合だけである。
        if (store.findSessionById(sessionId).isEmpty()) {
            retired.add(sessionId);
        }
        return CompletableFuture.completedFuture(null);
    }

    @Override
    public boolean supportsWorkspaceClose() {
        return service.supportsDrainedStop();
    }

    // 【補足】SSH プロビジョナーでは、コンテキスト変更（cwd 変更など）にワーカーの停止が伴うため、
    // そのバインディングでクローズできる場合だけ許可する。それ以外の方式は常に許可。
    @Override
    public boolean supportsWorkspaceContextChange(ContextBinding binding) {
        if (RuntimeProviderKinds.SSH_PROCESS.equals(primaryProvisioner.kind())) {
            return supportsWorkspaceClose(binding);
        }
        return true;
    }

    // 【補足】SSH ストレージ上のバインディングなら、ノードの存在を確認したうえで（ssh.node() は無ければ例外【推測】）対応とする。
    // それ以外は「プロビジョナーが SSH ではなく、ドレイン後の停止に対応している」場合だけ対応。
    @Override
    public boolean supportsWorkspaceClose(ContextBinding binding) {
        if (binding != null && ssh != null && ssh.runtimeStorage(binding) != null) {
            ssh.node(ssh.runtimeStorage(binding).nodeId());
            return true;
        }
        return !RuntimeProviderKinds.SSH_PROCESS
                .equals(primaryProvisioner.kind()) && primaryProvisioner.supportsDrainedStop();
    }

    // 【補足】以下のクローズ系メソッドは、いずれも RuntimeBrokerOperations への単純な委譲。
    // drainWorkspaceResources と recoverStoppedWorkspaceResources は同じメソッドを呼び、最後の引数で
    // 「既に停止したワーカーの後始末（recover）か」を区別する。
    @Override
    public void requestWorkspaceClose(String tenantId, String sessionId) {
        service.requestHarnessDrain(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> closeWorkspace(String tenantId, String sessionId) {
        return service.drainHarnessSession(tenantId, sessionId);
    }

    @Override
    public CompletionStage<Void> drainWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.drainHarnessResources(tenantId, sessionId, authority, false);
    }

    @Override
    public CompletionStage<Void> prepareWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.prepareHarnessResources(tenantId, sessionId, authority);
    }

    @Override
    public CompletionStage<Void> recoverStoppedWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return service.drainHarnessResources(tenantId, sessionId, authority, true);
    }

    @Override
    public ChildWorkspaceProvider childWorkspaces() {
        return childWorkspaces;
    }

    // 【補足】セッションの作業ディレクトリを targetCwdRelative に変更してよいか（インストール可能な場所か）を確認する。
    // Workspace Runtime が無い構成では常に使用不可。
    @Override
    public void verifyWorkspaceCwdTarget(ContextBinding binding,
            String targetCwdRelative) {
        if (workspaces == null) {
            throw WorkspaceExecutionStore.unavailable();
        }
        workspaces.verifyInstallable(binding, targetCwdRelative);
    }
}
