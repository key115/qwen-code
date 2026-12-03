package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.extensions.ManagedExtensionManagementService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.JsonNode;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: セッション単位で拡張機能（extension）をインストール・更新などする管理 API。
// 管理操作は時間がかかるため「操作（operation）」として非同期に扱い、次の流れで使う:
//   1. submit: Idempotency-Key 付きでコマンド（JSON）を投入し、operation を作る
//   2. query / operations/{operationId}: 進捗・結果を問い合わせる
//   3. lookup: 冪等キーから operation を探す（投入応答を受け取れなかった場合の再接続用）
//   4. continue: 中断した operation を再開、recover-previous: 前の状態への復旧として再開（resume の最後の引数 true）
// 公開 API（/v1/agents/sessions/{sessionId}/extensions）と Web Shell 用（/api/agent/web-shell/v1/session-extensions）がある。
// 実処理は control-plane の extensions/ManagedExtensionManagementService.java。
@RestController
public class ManagedExtensionManagementController {
    private static final String BASE = "/v1/agents/sessions/{sessionId}/extensions";
    private static final String WEB = "/api/agent/web-shell/v1/session-extensions";
    private final ManagedExtensionManagementService service;

    public ManagedExtensionManagementController(ManagedExtensionManagementService service) { this.service = service; }

    @GetMapping(BASE)
    public ResponseEntity<JsonNode> query(TenantContext tenant, @PathVariable String sessionId) {
        return noStore(service.query(tenant.tenantId(), tenant.requireActorId(), sessionId, null));
    }

    @PostMapping(BASE)
    public ResponseEntity<JsonNode> submit(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String key, @RequestBody JsonNode command) {
        return noStore(service.submit(tenant.tenantId(), tenant.requireActorId(), sessionId, key, command));
    }

    @GetMapping(BASE + "/operations/{operationId}")
    public ResponseEntity<JsonNode> operation(TenantContext tenant, @PathVariable String sessionId, @PathVariable String operationId) {
        return noStore(service.query(tenant.tenantId(), tenant.requireActorId(), sessionId, operationId));
    }

    public record Lookup(@NotBlank String idempotencyKey) { }

    @PostMapping(BASE + "/operations/lookup")
    public ResponseEntity<JsonNode> lookup(TenantContext tenant, @PathVariable String sessionId,
            @Valid @RequestBody Lookup request) {
        return noStore(service.lookup(tenant.tenantId(), tenant.requireActorId(), sessionId, request.idempotencyKey()));
    }

    @PostMapping(BASE + "/operations/{operationId}/continue")
    public ResponseEntity<JsonNode> resume(TenantContext tenant, @PathVariable String sessionId, @PathVariable String operationId) {
        return noStore(service.resume(tenant.tenantId(), tenant.requireActorId(), sessionId, operationId, false));
    }

    @PostMapping(BASE + "/operations/{operationId}/recover-previous")
    public ResponseEntity<JsonNode> recover(TenantContext tenant, @PathVariable String sessionId, @PathVariable String operationId) {
        return noStore(service.resume(tenant.tenantId(), tenant.requireActorId(), sessionId, operationId, true));
    }

    // 【補足】Web Shell 用の要求本文。record は Java 16 以降の不変データクラスで、@NotBlank 等は @Valid で検証される。
    public record WebQuery(@NotBlank String sessionId, String operationId) { }
    public record WebSubmit(@NotBlank String sessionId, @NotBlank String idempotencyKey, @NotNull JsonNode command) { }
    public record WebLookup(@NotBlank String sessionId, @NotBlank String idempotencyKey) { }

    @PostMapping(WEB + "/operations/lookup")
    public ResponseEntity<JsonNode> webLookup(TenantContext tenant, @Valid @RequestBody WebLookup request) {
        return noStore(service.lookup(tenant.tenantId(), tenant.requireActorId(), request.sessionId(), request.idempotencyKey()));
    }

    @PostMapping(WEB + "/query")
    public ResponseEntity<JsonNode> webQuery(TenantContext tenant, @Valid @RequestBody WebQuery request) {
        return noStore(service.query(tenant.tenantId(), tenant.requireActorId(), request.sessionId(), request.operationId()));
    }

    @PostMapping(WEB + "/submit")
    public ResponseEntity<JsonNode> webSubmit(TenantContext tenant, @Valid @RequestBody WebSubmit request) {
        return noStore(service.submit(tenant.tenantId(), tenant.requireActorId(), request.sessionId(), request.idempotencyKey(), request.command()));
    }

    @PostMapping(WEB + "/continue")
    public ResponseEntity<JsonNode> webResume(TenantContext tenant, @Valid @RequestBody WebQuery request) {
        return noStore(service.resume(tenant.tenantId(), tenant.requireActorId(), request.sessionId(), request.operationId(), false));
    }

    @PostMapping(WEB + "/recover-previous")
    public ResponseEntity<JsonNode> webRecover(TenantContext tenant, @Valid @RequestBody WebQuery request) {
        return noStore(service.resume(tenant.tenantId(), tenant.requireActorId(), request.sessionId(), request.operationId(), true));
    }

    private static ResponseEntity<JsonNode> noStore(JsonNode value) { return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(value); }
}
