package com.alibaba.qwen.code.managedagent.contracts.workspace;
import com.alibaba.qwen.code.managedagent.contracts.persistence.WorkspaceCsiRegistration;
import com.alibaba.qwen.code.managedagent.repository.ManagedWorkspaceRegistry;
// 【補足】このファイルの役割: CSI ワークスペース上に「非公開セッション」を作成する要求と結果の型をまとめたクラス。
// インスタンス化しない入れ物クラス（private コンストラクタ）で、中に 2 つの record を持つ。
// - Request: 作成要求。登録情報・実行者 ID・冪等性キー（同じキーの再送は同じ結果を返すための ID）などを検証する。
//   cwdRelative は "." 固定（ワークスペースのルートでのみ作成可能）。
// - Created: 作成結果。replayed=true なら同じ冪等性キーの既存結果を返したことを示す。
// server/.../maintenance/WorkspaceCsiSessionMain.java から使われる。
// 【補足】このディレクトリ（managed-kubernetes-archive）はビルド対象外の保管用ソース（同ディレクトリの README.md 参照）。
public final class PrivateCsiSession {
    private PrivateCsiSession() { }
    public record Request(WorkspaceCsiRegistration registration, String actorId,
            String idempotencyKey, String requestedRevision, String title, WorkspaceSelection workspace) {
        public Request {
            if (registration == null || workspace == null || !".".equals(workspace.cwdRelative())
                    || actorId == null || actorId.isEmpty()
                    || idempotencyKey == null || !idempotencyKey.matches("[\\x21-\\x7e]{1,128}")
                    || requestedRevision != null && (requestedRevision.isBlank() || requestedRevision.length() > 128)
                    || title != null && title.length() > 512) {
                throw new IllegalArgumentException("Invalid private CSI Session creation request");
            }
            ManagedWorkspaceRegistry.actorKey(registration.tenantId(), actorId);
        }
    }

    public record Created(String sessionId, String runtimeRequestKey, boolean replayed) {
    }
}
