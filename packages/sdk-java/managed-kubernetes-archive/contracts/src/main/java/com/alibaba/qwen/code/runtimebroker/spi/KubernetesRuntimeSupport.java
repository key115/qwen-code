package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.repository.WorkspaceCsiReservations;
import com.alibaba.qwen.code.runtimebroker.RuntimeBindingRepository;
import com.alibaba.qwen.code.runtimebroker.RuntimeProvisioner;

import java.net.URI;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: Kubernetes ランタイム機能を組み立てるためのファクトリ SPI。
// 実装は runtime-kubernetes の KubernetesRuntimeProviderFactory（ServiceLoader 等で差し替え可能にするための境界【推測】）。
// - createClient: API の URL・サービスアカウントトークン・CA 証明書から保守用クライアントを作る
// - createWorkspaceRuntime: Workspace CSI 用のランタイム（RuntimeProvisioner）を作る
// - protectionObjects: ボリューム保護のために作成すべき Kubernetes オブジェクト（ポリシーとバインディング）を返す
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public interface KubernetesRuntimeSupport {
    public KubernetesMaintenanceClient createClient(URI origin, Path tokenFile, Path caFile);

    public RuntimeProvisioner createWorkspaceRuntime(WorkspaceCsiRuntimeSpec spec,
            KubernetesMaintenanceClient client, WorkspaceCsiReservations reservations,
            RuntimeBindingRepository bindings);

    public List<Map<String, Object>> protectionObjects(WorkspaceCsiRegistration registration,
            String policyName, String bindingName);
}
