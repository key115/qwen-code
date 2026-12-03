package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.ApiModels.PermissionResponse;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicActionList;
import com.alibaba.qwen.code.managedagent.model.ApiModels.PublicCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionGetRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionQueryRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellActionRespondRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellCommandOperation;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellPage;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.session.ManagedActionService;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: セッション中の「アクション」（エージェントが利用者に求める許可・質問など。
// 例: ツール実行の承認待ち）を一覧・取得し、利用者の回答を受け付ける REST API。
// - /v1/agents/sessions/... は公開 API（REST 形式、ID はパスに入れる）。
// - /api/agent/web-shell/v1/actions/... はブラウザの Web Shell 向け（POST + JSON 本文の RPC 形式）。
// 実処理は session/ManagedActionService.java に委ねる。TenantContext は TenantContextArgumentResolver が注入し、
// tenantId/actorId で他人のセッションを操作できないようにする。
@RestController
public class ManagedActionController {
    private final ManagedActionService actions;

    public ManagedActionController(ManagedActionService actions) {
        this.actions = actions;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/actions")
    public PublicActionList list(
            TenantContext tenant,
            @PathVariable String sessionId,
            @RequestParam(required = false) String cursor,
            @RequestParam(defaultValue = "20") int limit,
            @RequestParam(name = "include_children", defaultValue = "false") boolean includeChildren) {
        return actions.listPublic(tenant.tenantId(), tenant.actorId(), sessionId, cursor, limit, includeChildren);
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/actions/{actionId}")
    public JsonNode get(
            TenantContext tenant, @PathVariable String sessionId, @PathVariable String actionId) {
        return actions.get(tenant.tenantId(), tenant.actorId(), sessionId, actionId, false);
    }

    // 【補足】アクションへの回答（承認・拒否・選択肢・自由回答など）を受け付ける。処理は非同期なので 202 Accepted を返す。
    // Idempotency-Key ヘッダーで同じ回答の再送を検出し、再送なら X-Qwen-Idempotent-Replay: true を返す。
    // inputRevision/policyRevision は、利用者が見ていた時点の版で、古い画面からの回答を弾くために使う【推測】。
    @PostMapping("/v1/agents/sessions/{sessionId}/actions/{actionId}/responses")
    public ResponseEntity<PublicCommandOperation> respond(
            TenantContext tenant,
            @PathVariable String sessionId,
            @PathVariable String actionId,
            @RequestHeader("Idempotency-Key") String idempotencyKey,
            @Valid @RequestBody PermissionResponse response) {
        var admission =
                actions.respond(
                        tenant.tenantId(),
                        tenant.actorId(),
                        sessionId,
                        actionId,
                        idempotencyKey,
                        response.kind(),
                        response.inputRevision(),
                        response.policyRevision(),
                        response.optionId(), response.answers(), true);
        return ResponseEntity.accepted()
                .header("X-Qwen-Idempotent-Replay", Boolean.toString(admission.replayed()))
                .body(actions.publicOperation(admission.operation(), admission.replayed()));
    }

    @PostMapping("/api/agent/web-shell/v1/actions/query")
    public WebShellPage<JsonNode> query(
            TenantContext tenant, @Valid @RequestBody WebShellActionQueryRequest request) {
        return actions.listWebShell(
                tenant.tenantId(),
                tenant.actorId(),
                request.sessionId(),
                request.cursor(),
                request.limit() == null ? 20 : request.limit(), Boolean.TRUE.equals(request.includeChildren()));
    }

    @PostMapping("/api/agent/web-shell/v1/actions/get")
    public JsonNode getWebShell(
            TenantContext tenant, @Valid @RequestBody WebShellActionGetRequest request) {
        return actions.get(
                tenant.tenantId(), tenant.actorId(), request.sessionId(), request.actionId(), true);
    }

    // 【補足】Web Shell 版の回答受付。本文の requestId を RequestIdFilter.useClientId() でリクエスト ID に採用する。
    // 最後の引数 false/true（公開 API では true）は、公開 API 由来かどうかを ManagedActionService に伝えるフラグ。
    @PostMapping("/api/agent/web-shell/v1/actions/respond")
    public ResponseEntity<WebShellCommandOperation> respondWebShell(
            TenantContext tenant,
            @Valid @RequestBody WebShellActionRespondRequest request,
            HttpServletRequest httpRequest,
            HttpServletResponse httpResponse) {
        RequestIdFilter.useClientId(httpRequest, httpResponse, request.requestId());
        var response = request.response();
        var admission =
                actions.respond(
                        tenant.tenantId(),
                        tenant.actorId(),
                        request.sessionId(),
                        request.actionId(),
                        request.idempotencyKey(),
                        response.kind(),
                        response.inputRevision(),
                        response.policyRevision(),
                        response.optionId(), response.answers(), false);
        return ResponseEntity.accepted()
                .body(actions.webOperation(admission.operation(), admission.replayed()));
    }
}
