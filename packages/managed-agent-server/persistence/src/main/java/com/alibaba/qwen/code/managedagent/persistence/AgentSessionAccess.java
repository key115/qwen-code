package com.alibaba.qwen.code.managedagent.persistence;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.ContextBinding;
import com.alibaba.qwen.code.runtimebroker.managedworkspace.WorkspaceAccess;

// 【補足】このファイルの役割: エージェントのセッション（Session）に対する操作の前に行う「アクセス権チェック」を集めた
// ユーティリティクラス（static メソッドのみ、インスタンス化しない）。
// - requireContextCompressionRead() は AgentExecutionOperations のコンテキスト圧縮（会話履歴の要約）処理から呼ばれる。
// - requireWorkspaceCreator() は AgentLifecycleOperations.requireWorkspaceCreator() 経由で、セッションの管理操作の前に呼ばれる。
// 権限が足りないときは ManagedAgentException（HTTP ステータス付きの例外）を投げ、HTTP 層でそのままエラー応答になる。
// 【補足】存在を隠すため、読めないセッションには 403 ではなく 404（session_not_found）を返す設計になっている。
final class AgentSessionAccess {
    private AgentSessionAccess() {
    }

    // 【補足】コンテキスト圧縮のために、セッションが属するワークスペース（Workspace）を読めるかを確認する。
    // 手順: 1) セッション自体が見えるか確認 → 2) ワークスペースに紐づかないセッションは非対応（400）
    // → 3) 実行者（actorId）のワークスペース権限を取得し、読めなければ 404。
    // 戻り値の WorkspaceAccess は呼び出し元が後続の処理（書き込み可否の判断など）で使う。
    static WorkspaceAccess requireContextCompressionRead(SessionRecord session, String actorId,
            JdbcManagedWorkspaceRegistry workspaces) {
        ManagedWorkspaceRegistry.requireSessionVisibility(
                session, actorId, workspaces);
        ContextBinding binding = session.workspace();
        if (binding == null) {
            throw new ManagedAgentException(400, "unsupported_feature",
                    "Context compression requires a Workspace Session.");
        }
        WorkspaceAccess access = workspaces.accessOf(session.tenantId(), actorId, binding.getWorkspaceId());
        if (!access.canRead()) {
            throw new ManagedAgentException(404, "session_not_found", "The Session was not found.");
        }
        return access;
    }

    // 【補足】セッションの管理操作（削除・設定変更など）を、そのセッションの所有者だけに許可するチェック。
    // ワークスペースを読めなければ 404（存在を明かさない）、読めても所有者でなければ 403 を投げる。
    static void requireWorkspaceCreator(SessionRecord session, String actorId, JdbcManagedWorkspaceRegistry workspaces) {
        ManagedWorkspaceRegistry.requireSessionVisibility(
                session, actorId, workspaces);
        if (!workspaces.canRead(session.tenantId(), actorId, session.workspace().getWorkspaceId())) {
            throw new ManagedAgentException(
                    404, "session_not_found", "The Session was not found.");
        }
        if (!workspaces.isSessionOwner(session.tenantId(), actorId, session.sessionId())) {
            throw new ManagedAgentException(403, "session_operation_forbidden",
                    "Only the Session owner may manage it.");
        }
    }
}
