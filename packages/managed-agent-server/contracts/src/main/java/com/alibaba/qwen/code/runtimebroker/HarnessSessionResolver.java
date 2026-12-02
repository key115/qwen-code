package com.alibaba.qwen.code.runtimebroker;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;

/**
 * Resolves the authoritative Runtime scope for one Harness Session.
 *
 * <p>The returned scope must remain stable for the lifetime of every Runtime
 * Session created under it. A genuine scope change requires a new Runtime
 * Session identity.
 *
 * 日本語
 * 1 つの Harness Session に対する正式な Runtime スコープを解決する。
 *
 * <p>このスコープで作成したすべての Runtime Session について、存続期間中は同じスコープを
 * 保つ必要がある。実際にスコープが変わる場合は、新しい Runtime Session ID が必要。
 */
public interface HarnessSessionResolver {
    public record WorkspaceContext(String cwdRelative, String contextRevision) { }
    public record Capabilities(RuntimeScope scope, WorkspaceContext workspaceContext) { }

    public default CompletionStage<Capabilities> resolveCapabilities(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        return resolveAdmission(harnessSessionId, authority).thenApply(scope -> new Capabilities(scope, null));
    }

    public CompletionStage<RuntimeScope> resolve(String harnessSessionId);

    /**
     * Resolves the scope for a route that admits new work (a warm). The
     * default is a plain resolve; an implementation that fences a closed
     * Session does so here, so teardown routes such as release and
     * unknown-outcome reconciliation still resolve that Session's scope.
     *
     * 日本語
     * 新規作業を受理する経路（ウォームアップ）のスコープを解決する。既定では通常の解決を行う。クローズ済みの Session を
     * 遮断する実装ではここで判定することで、解放や結果不明の照合などの終了処理では、その Session のスコープを引き続き解決できる。
     */
    public default CompletionStage<RuntimeScope> resolveAdmission(
            String harnessSessionId) {
        return resolve(harnessSessionId);
    }

    /**
     * The authority-carrying admission resolve. A null authority is the same
     * admission resolve, so an implementation that overrides only the one-arg
     * form keeps its fence.
     *
     * 日本語
     * 権限情報を受け取る受理用のスコープ解決。権限情報が null なら通常の受理用解決と同じで、引数 1 つの形式だけを上書きした実装でもその検査を維持する。
     */
    public default CompletionStage<RuntimeScope> resolveAdmission(
            String harnessSessionId, RuntimeLifecycleAuthority authority) {
        if (authority == null) {
            return resolveAdmission(harnessSessionId);
        }
        return resolve(harnessSessionId, authority);
    }

    public default CompletionStage<RuntimeScope> resolve(String harnessSessionId, RuntimeLifecycleAuthority authority) {
        if (authority != null) {
            return CompletableFuture.failedFuture(new RuntimeBrokerException(
                    409, "runtime_lifecycle_unavailable", "Lifecycle authority is unavailable", false));
        }
        return resolve(harnessSessionId);
    }

    public default CompletionStage<String> resolveTenant(String harnessSessionId) {
        return resolve(harnessSessionId).thenApply(RuntimeScope::getTenantId);
    }
}
