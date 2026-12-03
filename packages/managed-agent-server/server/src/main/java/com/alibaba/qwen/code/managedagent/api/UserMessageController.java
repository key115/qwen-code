package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.model.TenantContext;
import com.alibaba.qwen.code.managedagent.persistence.JdbcManagedUserMessageStore;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Command;
import com.alibaba.qwen.code.managedagent.repository.ManagedUserMessageStore.Snapshot;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: 「ユーザーメッセージのキュー」（エージェントが作業中でも次のメッセージを積んでおける機能）の
// 照会と操作（追加・編集・取り下げ・再開など）を行う API。
// - 公開 API: GET/POST /v1/agents/sessions/{sessionId}/user-messages
// - Web Shell 用: POST /api/agent/web-shell/v1/user-messages/query, /command
// 保存とルールの実装は persistence の JdbcManagedUserMessageStore（契約は repository/ManagedUserMessageStore）。
// 操作は Idempotency-Key（冪等キー）付きで、再送されても二重に追加されない。
@RestController
public class UserMessageController {
    private final JdbcManagedUserMessageStore messages;

    public UserMessageController(JdbcManagedUserMessageStore messages) { this.messages = messages; }

    // 【補足】Web Shell 用の要求本文。公開 API ではパス・ヘッダーで渡す値（sessionId、冪等キー）を本文に入れる。
    public record Query(String sessionId) { }
    public record WebCommand(String sessionId, String idempotencyKey, Command command) { }

    @GetMapping("/v1/agents/sessions/{sessionId}/user-messages")
    public Snapshot query(TenantContext tenant, @PathVariable String sessionId) {
        return messages.queryMessages(tenant.tenantId(), tenant.actorId(), sessionId);
    }

    @PostMapping("/v1/agents/sessions/{sessionId}/user-messages")
    public Snapshot command(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader("Idempotency-Key") String key, @RequestBody Command command) {
        return messages.command(tenant.tenantId(), tenant.actorId(), sessionId, key, command);
    }

    @PostMapping("/api/agent/web-shell/v1/user-messages/query")
    public Snapshot webQuery(TenantContext tenant, @RequestBody Query request) {
        return query(tenant, request.sessionId());
    }

    @PostMapping("/api/agent/web-shell/v1/user-messages/command")
    public Snapshot webCommand(TenantContext tenant, @RequestBody WebCommand request) {
        return command(tenant, request.sessionId(), request.idempotencyKey(), request.command());
    }
}
