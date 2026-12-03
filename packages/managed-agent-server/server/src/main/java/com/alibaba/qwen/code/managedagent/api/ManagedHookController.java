package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.catalog.ManagedHookCatalogService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.fasterxml.jackson.databind.JsonNode;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: セッションで有効なフック（hook: ツール実行前後などに自動で動く処理）の
// 一覧（カタログ）を返す読み取り専用 API。実処理は catalog/ManagedHookCatalogService。
// requireActorId() ではなく actorId()（null 可）を渡しているので、利用者未確定でも呼べる点に注意。
// 応答は時々刻々変わり得るので Cache-Control: no-store。
@RestController
public class ManagedHookController {
    private final ManagedHookCatalogService service;

    public ManagedHookController(ManagedHookCatalogService service) {
        this.service = service;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/hook-catalog")
    public ResponseEntity<JsonNode> get(TenantContext tenant, @PathVariable String sessionId) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(service.get(tenant.tenantId(), tenant.actorId(), sessionId));
    }
}
