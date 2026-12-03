package com.alibaba.qwen.code.managedagent.artifact;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellToolDetails;
import com.alibaba.qwen.code.managedagent.model.StoreModels.SessionRecord;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.repository.ManagedToolDetailsStore;
import com.alibaba.qwen.code.managedagent.session.ManagedAgentService;
import org.springframework.stereotype.Service;

// 【補足】このファイルの役割: Web Shell 画面でツール呼び出し（tool call）の詳細（入力・出力の全文など）を
// 取得するサービス。会話一覧には要約だけを載せ、ユーザーが展開したときにこのサービスで詳細を読む想定。
// 呼び出し元: server/.../api/ManagedToolDetailsController（POST /api/agent/web-shell/v1/tool-details/get）。
// 実データの読み出しは repository/ManagedToolDetailsStore に委譲し、ここでは主に認可（閲覧可否）を担当する。
@Service
public class ManagedToolDetailsService {
    private final ManagedAgentService sessions;
    private final ManagedToolDetailsStore details;

    public ManagedToolDetailsService(ManagedAgentService sessions,
            ManagedToolDetailsStore details) {
        this.sessions = sessions;
        this.details = details;
    }

    // 【補足】指定セッション内の 1 アイテム（itemId）のツール詳細を返す。
    // 手順:
    //   1. authorize() で「この利用者がこのセッションを読めるか」「セッションが削除中でないか」を確認
    //   2. ストアからテナント・ワークスペース・セッション単位で詳細を読み出す
    //   3. もう一度 authorize() する
    // 【推測】3 の再確認は、読み出し中にセッションが削除開始（DELETING）された場合に、
    // 削除済みデータを返してしまう競合（race condition）を防ぐためと思われる。
    public WebShellToolDetails get(TenantContext tenant, String sessionId, String itemId) {
        SessionRecord session = authorize(tenant, sessionId);
        WebShellToolDetails result = details.read(tenant.tenantId(), session.workspace().getWorkspaceId(),
                session.sessionId(), itemId);
        authorize(tenant, sessionId);
        return result;
    }

    // 【補足】閲覧権限チェック。actorId（操作者 ID）が必須で、ManagedAgentService.requireReadableSession() が
    // 読めないセッションなら例外を投げる。ワークスペース未割り当て、または削除中のセッションは
    // 存在を隠すために 404（tool_details_not_found）として扱う。
    private SessionRecord authorize(TenantContext tenant, String sessionId) {
        tenant.requireActorId();
        SessionRecord session = sessions.requireReadableSession(tenant.tenantId(), tenant.actorId(), sessionId);
        if (session.workspace() == null || "DELETING".equals(session.status())) {
            throw new ManagedAgentException(404, "tool_details_not_found", "Tool details are unavailable.");
        }
        return session;
    }
}
