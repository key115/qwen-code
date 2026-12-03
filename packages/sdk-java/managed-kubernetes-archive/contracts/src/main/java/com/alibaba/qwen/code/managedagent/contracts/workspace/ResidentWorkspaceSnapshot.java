package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.contracts.runtime.ProtectionIdentity;
import com.alibaba.qwen.code.managedagent.contracts.runtime.WorkerArtifact;
import com.alibaba.qwen.code.managedagent.settings.ManagedAgentSettings;
import com.alibaba.qwen.code.runtimebroker.WorkspaceExecutionProfile;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.List;
import java.util.Objects;

// 【補足】このファイルの役割: 常駐（Resident）ワークスペース 1 件の構成のスナップショット（不変データ）。
// ワークスペース ID と世代、ボリューム登録、保護設定、起動するコンテナイメージとコマンド、配布する成果物を保持する。
// コンパクトコンストラクタでの検証:
// - image はダイジェスト固定（"名前@sha256:<64 桁>"）でなければならない（タグの差し替えによる別イメージ起動を防ぐ）
// - command は 1〜32 要素、各要素は空でなく 8192 文字以下で NUL を含まない
// - artifacts は 48 件以下、null 無し、ConfigMap 名の重複無し
// - 最後に ContextBinding を生成して、テナント・ワークスペース・ストレージの組が正しいかも検証する（生成結果は捨てる）
// persistence の ResidentWorkspaceRetirementStore から使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public record ResidentWorkspaceSnapshot(
        String workspaceId,
        long workspaceGeneration,
        WorkspaceCsiRegistration
                registration,
        ProtectionIdentity protection,
        String image,
        List<String> command,
        List<WorkerArtifact> artifacts)
        implements ManagedAgentSettings.RuntimeBroker
                .ResidentWorkspace {
    public ResidentWorkspaceSnapshot {
        if (registration == null
                || protection == null
                || workspaceId == null
                || workspaceId.isBlank()
                || workspaceGeneration < 1
                || image == null
                || !image.matches("[^\\s]+@sha256:[0-9a-f]{64}")
                || command == null
                || command.isEmpty()
                || command.size() > 32
                || command.stream()
                        .anyMatch(
                                value ->
                                        value == null
                                                || value.isBlank()
                                                || value.length() > 8192
                                                || value.indexOf('\0') >= 0)
                || artifacts == null
                || artifacts.size() > 48
                || artifacts.stream().anyMatch(Objects::isNull)
                || artifacts.stream()
                                .map(
                                        com.alibaba.qwen.code.managedagent.contracts.runtime
                                                        .WorkerArtifact
                                                ::configMapName)
                                .distinct()
                                .count()
                        != artifacts.size()) {
            throw new IllegalArgumentException("Invalid resident Workspace configuration");
        }
        new ContextBinding(
                registration.tenantId(),
                workspaceId,
                workspaceGeneration,
                registration.storageId(),
                ".",
                WorkspaceExecutionProfile.CONTEXT_CONFIG_REF,
                1);
        command = List.copyOf(command);
        artifacts = List.copyOf(artifacts);
    }
}
