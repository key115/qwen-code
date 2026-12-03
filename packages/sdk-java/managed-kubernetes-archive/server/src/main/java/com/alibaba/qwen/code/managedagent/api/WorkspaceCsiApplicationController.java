package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.WorkspaceCsiApplicationStore;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

// 【補足】このファイルの役割: Workspace CSI アプリケーションの退役（csi-retirement）を操作する内部 HTTP API
// （Spring MVC の REST コントローラー）。実処理はすべて WorkspaceCsiApplicationStore に委譲する。
// セッションストアと Runtime Broker の両方が有効（設定値 true）なときだけ Bean 登録される（@ConditionalOnProperty）。
// エンドポイント（パスの先頭は /internal/managed-session-store/v1/sessions/{sessionId}）:
//   - GET  /csi-retirement                    : 退役処理の現在状態を取得する。
//   - POST /csi-retirement:freeze|cut|finalize : 退役の各段階（凍結 → 切り離し → 最終確定）を進める。
//   - POST /csi-retirement:worker-authority    : 元のランタイム（ワーカー）が Bearer トークンで権限を確認する。
// TenantContext 引数は、【推測】リクエストの認証情報からテナントを解決する独自の引数リゾルバーで注入される。
// このディレクトリはビルド対象外のアーカイブ（managed-kubernetes-archive/README.md 参照）。
@RestController
@ConditionalOnProperty(prefix = "qwen.managed-agent", name = {"session-store.enabled", "runtime-broker.enabled"}, havingValue = "true")
@RequestMapping("/internal/managed-session-store/v1/sessions/{sessionId}")
public class WorkspaceCsiApplicationController {
    private final WorkspaceCsiApplicationStore store;

    public WorkspaceCsiApplicationController(WorkspaceCsiApplicationStore store) {
        this.store = store;
    }

    @GetMapping("/csi-retirement")
    public WorkspaceCsiApplicationStore.Status status(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String token,
            @RequestParam String workspaceId, @RequestParam String retirementId) {
        return store.status(tenant.tenantId(), sessionId, workspaceId, retirementId, token);
    }

    // 【補足】{action:freeze|cut|finalize} はパス変数に正規表現制約を付けた Spring の書き方で、
    // この 3 値以外の action は 404 になる。本文は検証のため生のバイト列（byte[]）のまま受け取る。
    @PostMapping(value = "/csi-retirement:{action:freeze|cut|finalize}", consumes = "application/json")
    public WorkspaceCsiApplicationStore.Status command(TenantContext tenant, @PathVariable String sessionId,
            @PathVariable String action, @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String token,
            @RequestBody byte[] bytes) {
        return store.command(tenant.tenantId(), sessionId, token, action, bytes);
    }

    @PostMapping(value = "/csi-retirement:worker-authority", consumes = "application/json")
    public Map<String, Object> workerAuthority(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(HttpHeaders.AUTHORIZATION) String authorization, @RequestBody byte[] bytes) {
        // 【補足】"Bearer " + 最大 512 文字のトークン（＋末尾の = パディング）という形式以外は、ストアに渡す前に 401 で拒否する。
        // substring(7) で先頭の "Bearer "（7 文字）を取り除いたトークン本体を渡す。
        if (authorization.length() > 519 || !authorization.matches("Bearer [A-Za-z0-9._~+/-]{1,512}=*")) {
            throw new ManagedAgentException(401, "csi_application_authority_unauthorized", "Original Runtime authentication failed.");
        }
        return store.workerAuthority(tenant.tenantId(), sessionId, authorization.substring(7), bytes);
    }
}
