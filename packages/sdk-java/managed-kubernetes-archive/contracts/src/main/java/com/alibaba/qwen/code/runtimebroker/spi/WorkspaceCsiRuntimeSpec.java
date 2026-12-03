package com.alibaba.qwen.code.runtimebroker.spi;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity;
import com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact;

import java.time.Duration;
import java.util.List;

// 【補足】このファイルの役割: Workspace CSI ランタイム（ワーカー Pod）を起動するための設定一式。
// ボリューム登録、保護設定、クラスタードメイン、コンテナイメージとコマンド、配布する成果物、起動待ちタイムアウト、
// 認可サーバーの origin を持つ。KubernetesRuntimeSupport.createWorkspaceRuntime() に渡される。
// コンパクトコンストラクタで command / artifacts を List.copyOf で不変コピーし、外部からの変更を防ぐ。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record WorkspaceCsiRuntimeSpec(WorkspaceCsiRegistration registration,
        ProtectionIdentity protection, String clusterDomain, String image, List<String> command,
        List<WorkerArtifact> artifacts, Duration startupTimeout, String authorityOrigin) {
    public WorkspaceCsiRuntimeSpec {
        command = List.copyOf(command);
        artifacts = List.copyOf(artifacts);
    }
}
