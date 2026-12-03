package com.alibaba.qwen.code.managedagent.repository;

import com.alibaba.qwen.code.managedagent.contracts.workspace.WorkspaceSelection;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceActor;

import java.nio.charset.StandardCharsets;
import java.util.Collection;
import java.util.List;
import java.util.Map;

// 【補足】このファイルの役割: Workspace（エージェントが作業するファイル領域）の登録情報と、利用者（actor）ごとの
// アクセス権を問い合わせるための契約。
// - 実装: persistence の JdbcManagedWorkspaceRegistry。
// - 利用元: server の WorkspaceDiscoveryController（Workspace 一覧 API）、persistence の AgentSessionQueries /
//   ChildSessionAdmissions / WorkspaceCreationStore、control-plane の ManagedExtensionPackageService（accessOf）など。
// 主な問い合わせ:
// - 誰が見られるか（canRead / listReadable / findReadable）、どの権限を持つか（accessOf）
// - セッションの作成者・所有者か（createdSession / isSessionOwner）
// - セッション作成時の Workspace 解決（resolveForCreation）
// - 外部ストレージ（利用者が登録したストレージ）上の Workspace が使えるか（external*）
public interface ManagedWorkspaceRegistry {
    // 【補足】所有者専用（ownerOnly）のセッションを、所有者以外が見ようとしたら 404 にする。
    // 403 ではなく 404 にするのは、他人のセッションの存在自体を知られないようにするため（情報漏えい対策）。
    public static void requireSessionVisibility(
            StoreModels.SessionRecord session,
            String actorId, ManagedWorkspaceRegistry workspaces) {
        if (session.ownerOnly() && !workspaces.isSessionOwner(session.tenantId(), actorId, session.sessionId())) {
            throw new ManagedAgentException(
                    404, "session_not_found", "The Session was not found.");
        }
    }

    // 【補足】この操作者がセッションを作成したか／所有者か。
    public boolean createdSession(String tenantId, String actorId, String sessionId);

    public boolean isSessionOwner(String tenantId, String actorId, String sessionId);

    // 【補足】操作者の Workspace に対する権限レベル（WorkspaceAccess。例: 読み取りのみ、OPERATOR など）。
    public WorkspaceAccess accessOf(String tenantId, String actorId,
            String workspaceId);

    public boolean canRead(String tenantId, String actorId,
            String workspaceId);

    // 【補足】閲覧可能な Workspace を ID 順にページングで返す（afterId より後）。
    public List<WorkspaceSummary> listReadable(String tenantId,
            String actorId, String afterId, int limit);

    public WorkspaceSummary findReadable(String tenantId, String actorId,
            String workspaceId);

    // 【補足】複数の Workspace ID をまとめて閲覧可否を判定する（閲覧できる ID だけがマップに入る）。
    public Map<String, ReadableGrant> findReadable(
            String tenantId, String actorId,
            Collection<String> workspaceIds);

    // 【補足】操作者の既定の Workspace（Workspace を指定せずにセッションを作るとき用）。
    public WorkspaceSummary readableDefault(String tenantId,
            String actorId);

    // 【補足】セッションが記録しているバインディング（Workspace の世代とストレージ ID）が、現在の Workspace 登録と一致するか。
    // Workspace が作り直されたりストレージが替わったりしていれば false。
    public boolean bindingCurrent(String tenantId, String workspaceId,
            long generation, String storageId);

    /** Whether any registered EXTERNAL storage can host an external Workspace. （登録済みの EXTERNAL ストレージのいずれかが、外部 Workspace を載せられるか。） */
    public boolean externalFilesAvailable();

    // 【補足】このバインディングで外部 files プロファイルを使ってよいか。
    public boolean externalFilesAllowed(ContextBinding binding);

    /** Whether the external foreground-Shell profile is negotiated and current. （外部のフォアグラウンド Shell プロファイルが交渉済みで、現在も有効か。） */
    public boolean externalShellAllowed(ContextBinding binding);

    /** Whether the external foreground-Shell profile is negotiated at all. （外部のフォアグラウンド Shell プロファイルが、そもそも交渉されているか。） */
    public default boolean externalShellAvailable() {
        return false;
    }

    // 【補足】一覧表示用の Workspace 情報。canCreateSession はセッションを作れるか、defaultCwdRelative は既定の作業ディレクトリ、
    // canSelectDirectory は作業ディレクトリを選べるか。4 引数の補助コンストラクタは、ルート "." でディレクトリ選択不可とする。
    public record WorkspaceSummary(String workspaceId, String displayName,
            String state, boolean canCreateSession, String defaultCwdRelative, boolean canSelectDirectory) {
        public WorkspaceSummary(String workspaceId, String displayName, String state, boolean canCreateSession) {
            this(workspaceId, displayName, state, canCreateSession, ".", false);
        }
    }

    // 【補足】閲覧可否の判定結果。Workspace の世代とストレージ ID も添える（バインディングの照合用）。
    public record ReadableGrant(String workspaceId, long workspaceGeneration,
            String storageId, boolean canCreateSession) {
    }

    // 【補足】セッション作成時に、利用者が選んだ Workspace と作業ディレクトリを検証して、実行用のバインディングへ解決する。
    // configRef / policyRef は、その時点の Workspace 設定とポリシーへの参照（セッションに固定される）。
    public ResolvedBinding resolveForCreation(String tenantId,
            String actorId, WorkspaceSelection selection);

    public record ResolvedBinding(ContextBinding binding, String configRef,
            String policyRef) {
    }

    // 【補足】操作者を表す DB 用のキー（WorkspaceActor が生成する ID の UTF-8 バイト列）。
    public static byte[] actorKey(String tenantId, String actorId) {
        return new WorkspaceActor(tenantId, actorId).getActorId()
                .getBytes(StandardCharsets.UTF_8);
    }
}
