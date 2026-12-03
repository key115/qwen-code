package com.alibaba.qwen.code.runtimebroker.provisioning.kubernetes;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.workspace.ResidentWorkspaceCatalog;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.BrokerValues;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;
import com.alibaba.qwen.code.runtimebroker.RuntimeTransport;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesMaintenanceClient;
import com.alibaba.qwen.code.runtimebroker.spi.KubernetesRuntimeSupport;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderDependencies;
import com.alibaba.qwen.code.runtimebroker.spi.RuntimeProviderFactory;
import com.alibaba.qwen.code.runtimebroker.spi.WorkspaceCsiRuntimeSpec;

import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;

// 【補足】このファイルの役割: Kubernetes 上の「常駐ワークスペース（Resident Workspace）/ Workspace CSI」用
// ランタイムプロバイダーを生成するファクトリー。Java 標準の ServiceLoader で検出される
// （src/main/resources/META-INF/services/...RuntimeProviderFactory に登録）。
// Runtime Broker は設定のプロビジョナー種別が kinds() の値（"kubernetes-workspace"）と一致したとき、
// validate() で設定を検証し、create() で ResidentWorkspaceProvisioner を作る。
// KubernetesRuntimeSupport としては、保守コマンド（WorkspaceCsiRuntimeMain 等）向けに Kubernetes API クライアントや
// CSI ランタイムのプロビジョナー、保護用オブジェクト（ポリシー/バインディング）の生成も提供する。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
public final class KubernetesRuntimeProviderFactory implements RuntimeProviderFactory, KubernetesRuntimeSupport {
    @Override
    public Set<String> kinds() {
        return Set.of(WorkspaceCsiReservations.PROVISIONER_KIND);
    }

    @Override
    // 【補足】常駐ワークスペースは「CSI ボリュームによるファイル操作専用」の排他的な構成でしか動かない。
    // そのため、隔離クラスが "workspace" であること、ファイル機能が有効でシェル機能が無効であること、
    // 他のワークスペース機能（ローカル再起動復旧、子ワークスペース、マウント、SSH ノード等）が無効であること、
    // Kubernetes API の URL（HTTPS 必須）・トークン・CA ファイルが設定されていることを起動時に検証する。
    // 末尾の Path.of(...) は戻り値を使わず、パス文字列として不正なら例外を出させるためだけに呼んでいる。
    public void validate(ManagedAgentSettings settings) {
        var config = settings.getRuntimeBroker();
        new ResidentWorkspaceCatalog(config.getResidentWorkspaces());
        if (config.getResidentWorkspaces().isEmpty() || !"workspace".equals(config.getIsolationClass())
                || config.isTrustedLocalRebootRecovery() || config.isVerifiedWorkspaceRecoveryEnabled()
                || config.isChildWorkspacesEnabled() || !config.getWorkspaceMounts().isEmpty()
                || !config.getSsh().getNodes().isEmpty()
                || !settings.getHarness().isWorkspaceFilesEnabled() || settings.getHarness().isWorkspaceShellEnabled()
                || config.getResidentKubernetesApiUrl().isBlank() || config.getResidentKubernetesTokenFile().isBlank()
                || config.getResidentKubernetesCaFile().isBlank()) {
            throw new IllegalStateException("Resident Workspace requires exclusive CSI/files configuration");
        }
        URI origin = BrokerValues.requireOrigin(URI.create(config.getResidentKubernetesApiUrl()), "Kubernetes API origin");
        if (!"https".equals(origin.getScheme())) {
            throw new IllegalStateException("Kubernetes API must be an HTTPS origin");
        }
        Path.of(config.getResidentKubernetesTokenFile());
        Path.of(config.getResidentKubernetesCaFile());
    }

    @Override
    public RuntimeProvisioner create(ManagedAgentSettings settings, RuntimeTransport transport,
            RuntimeProviderDependencies dependencies) {
        validate(settings);
        return new ResidentWorkspaceProvisioner(settings, dependencies.csiReservations(), dependencies.bindings());
    }

    @Override
    // 【補足】起動前チェック（preflight）: Kubernetes のトークンファイルと CA 証明書ファイルが読めるかを確認し、
    // 結果を PASS / FAIL の Check 一覧として返す（運用者が設定ミスに気付けるようにするため）。
    public List<Check> preflight(ManagedAgentSettings settings) {
        var config = settings.getRuntimeBroker();
        return List.of(readable("kubernetes-token", config.getResidentKubernetesTokenFile()),
                readable("kubernetes-ca", config.getResidentKubernetesCaFile()));
    }

    private static Check readable(String name, String file) {
        return Files.isReadable(Path.of(file)) ? new Check(name, Status.PASS, file, null)
                : new Check(name, Status.FAIL, "Kubernetes credential file is not readable", "check " + name + " path and permissions");
    }

    @Override
    public KubernetesMaintenanceClient createClient(URI origin, Path tokenFile, Path caFile) {
        return new KubernetesHttpRuntimeClient(origin, tokenFile, caFile);
    }

    @Override
    // 【補足】保守コマンドから単一の CSI 登録に対するプロビジョナーを組み立てる。
    // WorkspaceCsiResourceGuard は Kubernetes 上のリソース（Pod 等）が登録・保護設定どおりかを検査する役。
    public RuntimeProvisioner createWorkspaceRuntime(WorkspaceCsiRuntimeSpec spec, KubernetesMaintenanceClient client,
            WorkspaceCsiReservations reservations, RuntimeBindingRepository bindings) {
        var guard = new WorkspaceCsiResourceGuard(client, spec.clusterDomain(), spec.registration(), spec.protection());
        return new WorkspaceCsiRuntimeProvisioner(reservations, bindings, spec.registration(), client, guard,
                spec.image(), spec.command(), spec.startupTimeout(), spec.artifacts(), spec.authorityOrigin());
    }

    @Override
    public List<Map<String, Object>> protectionObjects(WorkspaceCsiRegistration registration,
            String policyName, String bindingName) {
        return List.of(WorkspaceCsiResourceGuard.policy(registration, policyName),
                WorkspaceCsiResourceGuard.binding(policyName, bindingName));
    }
}
