package com.alibaba.qwen.code.managedagent.contracts.workspace;

import com.alibaba.qwen.code.managedagent.repository.WorkspaceExecutionStore;
import com.alibaba.qwen.code.runtimebroker.RuntimeLifecycleAuthority;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

// 【補足】このファイルの役割: コントロールプレーン（セッション管理）から、設定された Runtime バックエンド
// （ツールを実際に実行するワーカー・Workspace ストレージを持つ側）のライフサイクルを操作するための橋渡し。
// - 実装: control-plane の ManagedRuntimeCoordinator（Workspace Runtime あり）、server の EmbeddedRuntimeBroker（それを包む）。
// - 主な呼び出し元: HarnessCoordinator（ターン開始前の warm）、SessionLifecycleCoordinator（クローズ・削除時の
//   drain / requestWorkspaceClose / closeWorkspace / *WorkspaceResources）、ChildWorkspaceService（childWorkspaces）。
// - default メソッドは「対応していない」既定動作（false や UnsupportedOperationException）を返すので、
//   Runtime を持たない構成では warm/drain だけ実装すればよい。
// 【補足】CompletionStage は Java の非同期結果（JS の Promise に相当）。呼び出し側は toCompletableFuture().join() で待つことが多い。

/** Control-plane lifecycle bridge to the configured Runtime backend. （コントロールプレーンから、設定済みの Runtime バックエンドへのライフサイクルの橋渡し。） */
public interface RuntimeWarmer {
    /** Whether this host provides Runtime warm-up; this is not a readiness probe. （このホストが Runtime のウォームアップ機能を提供するか。準備完了かどうかの確認ではない。） */
    public boolean isEnabled();

    /**
     * Prepares the binding for the original Harness Session. Completion means
     * warm-up finished; callers must still acquire their execution binding.
     * A retired Session fails instead of creating a replacement Session.
     *
     * 日本語
     * 元の Harness セッション用にバインディングを準備する。完了はウォームアップが終わったことを意味するだけで、
     * 呼び出し側は別途実行用のバインディングを取得しなければならない。退役済みのセッションは、
     * 代わりのセッションを作らずに失敗する。
     */
    public CompletionStage<Void> warm(String sessionId);

    /**
     * Retires Session admission during close/delete. Completion alone is not
     * proof that a worker stopped or Workspace storage may be released; those
     * operations use the explicit Workspace lifecycle methods below.
     *
     * 日本語
     * クローズ・削除の際に、セッションの受け付け（admission）を終了させる。完了しただけでは、ワーカーが停止した
     * ことや Workspace のストレージを解放してよいことの証明にはならない。それらは下の明示的な
     * Workspace ライフサイクル用メソッドで行う。
     */
    public CompletionStage<Void> drain(String sessionId);

    // 【補足】Workspace のクローズ（ワーカー停止とストレージ解放の手続き）に対応しているか。既定は非対応。
    // 下の 2 つのオーバーロードは、ツールプロファイルやバインディングごとに判定したいときの版。
    // 外部（external）プロファイルの Workspace は利用者側が管理するので、クローズ対象にしない。
    public default boolean supportsWorkspaceClose() {
        return false;
    }

    default boolean supportsWorkspaceClose(String profile) {
        return !WorkspaceToolProfiles.isExternal(profile)
                && supportsWorkspaceClose();
    }

    public default boolean supportsWorkspaceClose(ContextBinding binding) {
        return supportsWorkspaceClose();
    }

    // 【補足】warmer が null（Runtime 無しの構成）でも安全に呼べる判定ヘルパー。
    public static boolean supportsClose(RuntimeWarmer warmer, ContextBinding binding) {
        return warmer != null && warmer.supportsWorkspaceClose(binding);
    }

    // 【補足】以下は Workspace に紐付いたセッションのクローズ手順（SessionLifecycleCoordinator から呼ばれる）:
    // - requestWorkspaceClose: Harness セッションのドレイン（新規受け付け停止）を要求する（永続的なフェンスを立てる）
    // - closeWorkspace: Harness セッションのドレイン完了まで待つ
    // - prepareWorkspaceResources / drainWorkspaceResources: ライフサイクル v2 で MCP サーバーなどの付随リソースを
    //   準備・停止する。authority はライフサイクル操作の権限（どの操作がリソースを動かしてよいか）を示す
    // - recoverStoppedWorkspaceResources: 停止済みリソースの後始末を回復する（MCP プロファイルの失敗時）
    // いずれも既定では「未対応」として失敗する。
    public default void requestWorkspaceClose(String tenantId, String sessionId) {
        throw new UnsupportedOperationException("Workspace close is unavailable");
    }

    public default CompletionStage<Void> closeWorkspace(String tenantId, String sessionId) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace close is unavailable"));
    }

    public default CompletionStage<Void> drainWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace resource drain is unavailable"));
    }

    public default CompletionStage<Void> prepareWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Workspace resource preparation is unavailable"));
    }

    public default CompletionStage<Void> recoverStoppedWorkspaceResources(String tenantId, String sessionId,
            RuntimeLifecycleAuthority authority) {
        return CompletableFuture.failedFuture(
                new UnsupportedOperationException("Stopped Workspace recovery is unavailable"));
    }

    /**
     * The W2 settlement probe: verifies the target directory of a cwd
     * change against the administrator mount mapping, its continuity and
     * the storage guard, without claiming storage or contacting a worker.
     * A warmer without a Workspace Runtime cannot answer it; admission is
     * gated on the workspace-files deployment shape, which requires one.
     * The refusal is a terminal workspace_unavailable, never a retry.
     *
     * 日本語
     * W2 の確定前チェック（settlement probe）。cwd（作業ディレクトリ）変更の移動先ディレクトリを、管理者が設定した
     * マウント対応表、ストレージの連続性、ストレージガードに照らして検証する。ストレージの確保やワーカーへの
     * 接続は行わない。Workspace Runtime を持たない warmer はこれに答えられないが、受け付け側は
     * workspace-files の配置構成（Runtime が必須）を条件にしているので問題にならない。
     * 拒否は終端の workspace_unavailable であり、再試行はしない。
     */
    public default void verifyWorkspaceCwdTarget(ContextBinding binding,
            String targetCwdRelative) {
        throw WorkspaceExecutionStore.unavailable();
    }

    // 【補足】このバインディングでセッションのコンテキスト（cwd など）変更を許すか。既定は許可。
    // ManagedAgentService が cwd 変更要求を受けたときの判定に使う。
    public default boolean supportsWorkspaceContextChange(ContextBinding binding) {
        return true;
    }

    /**
     * The child Workspace capability of the isolation slice (#13753 I1),
     * or null when this host cannot create a child Workspace: it is off
     * by default and needs a control plane that mounts the storage.
     *
     * 日本語
     * 分離スライス（#13753 I1）の子 Workspace 機能。このホストが子 Workspace を作れない場合は null。
     * 既定では無効で、ストレージをマウントしているコントロールプレーンが必要。
     */
    public default ChildWorkspaceProvider childWorkspaces() {
        return null;
    }
}
