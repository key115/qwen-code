package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.nio.file.Path;

// 【補足】このファイルの役割: 子 Workspace 機能を提供する Workspace プロバイダーの窓口。
// RuntimeWarmer.childWorkspaces() から取得する（コントロールプレーンがストレージをマウントしている
// 構成＝ManagedRuntimeCoordinator / EmbeddedRuntimeBroker のときだけ非 null）。
// control-plane の ChildWorkspaceService が、null かどうかで機能の有無を判定し、
// storageRoot() で作業ルートを得てから git() の各操作（ChildWorktreeOperations）を呼ぶ。

/**
 * The Workspace provider's child Workspace capability (#13753 I1): the
 * verified root of a binding's storage and the Git steps that run inside
 * it. Only a provider whose control plane mounts the storage answers one;
 * {@link com.alibaba.qwen.code.managedagent.contracts.workspace.RuntimeWarmer#childWorkspaces()} is null everywhere else.
 *
 * 日本語
 * Workspace プロバイダーが持つ子 Workspace 機能（#13753 I1）。バインディングのストレージの検証済みルートと、
 * その中で実行する Git の各手順を提供する。コントロールプレーンがストレージをマウントしている
 * プロバイダーだけが応答し、それ以外では RuntimeWarmer#childWorkspaces() は null になる。
 */
public interface ChildWorkspaceProvider {
    /**
     * The canonical mount root of the binding's storage, after the same
     * continuity check an acquisition makes. Refuses with the terminal
     * workspace_unavailable when the storage has no mount here.
     *
     * 日本語
     * バインディングのストレージの正規化済みマウントルート。取得（acquisition）時と同じ連続性チェック
     * （別のストレージにすり替わっていないかの確認）を行った後に返す。ここにマウントが無ければ、
     * 終端エラー workspace_unavailable で拒否する。
     */
    public Path storageRoot(ContextBinding binding);

    // 【補足】ストレージ内で実行する Git 操作群（実装は adapters の ChildWorktreeGit）。

    public ChildWorktreeOperations git();
}
