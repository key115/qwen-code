package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.catalog.ManagedSkillCatalogService;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionRequest;
import com.alibaba.qwen.code.managedagent.model.ApiModels.WebShellSessionSkills;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: セッションで使えるスキル（skill）の一覧を返す読み取り専用 API。
// 公開 API（GET /v1/agents/sessions/{sessionId}/skills）と Web Shell 用（POST .../session-skills/query）があり、
// 実処理は catalog/ManagedSkillCatalogService。応答はキャッシュさせない（no-store）。
@RestController
public class ManagedSessionSkillsController {
    private final ManagedSkillCatalogService skills;

    public ManagedSessionSkillsController(ManagedSkillCatalogService skills) {
        this.skills = skills;
    }

    @GetMapping("/v1/agents/sessions/{sessionId}/skills")
    public ResponseEntity<WebShellSessionSkills> get(TenantContext tenant, @PathVariable String sessionId) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore())
                .body(skills.get(tenant.tenantId(), tenant.requireActorId(), sessionId));
    }

    @PostMapping("/api/agent/web-shell/v1/session-skills/query")
    public ResponseEntity<WebShellSessionSkills> query(TenantContext tenant,
            @Valid @RequestBody WebShellSessionRequest request) {
        return get(tenant, request.sessionId());
    }
}
