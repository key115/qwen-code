package com.alibaba.qwen.code.managedagent.api;

import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Query;
import com.alibaba.qwen.code.managedagent.contracts.memory.MemoryModels.Result;
import com.alibaba.qwen.code.managedagent.contracts.persistence.ManagedSessionStoreModels;
import com.alibaba.qwen.code.managedagent.memory.ManagedMemoryService;
import com.alibaba.qwen.code.managedagent.model.TenantContext;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;

// 【補足】このファイルの役割: ワーカー（セッションを実行する Qwen Code プロセス）が長期記憶を検索するための内部 API。
// 経路は /internal/managed-session-store/v1/...（利用者向けではない）。
// 呼び出し元はセッションの書き込み権限を示す writer token をヘッダーで渡し、
// ManagedMemoryService がそのトークンとセッションの対応を検証してから検索する。
@RestController
public class ManagedMemorySessionController {
    private final ManagedMemoryService service;

    public ManagedMemorySessionController(ManagedMemoryService service) { this.service = service; }

    @PostMapping("/internal/managed-session-store/v1/sessions/{sessionId}/memory:query")
    public Result query(TenantContext tenant, @PathVariable String sessionId,
            @RequestHeader(ManagedSessionStoreModels.WRITER_TOKEN_HEADER) String writerToken,
            @RequestBody Query query) {
        return service.query(tenant.tenantId(), sessionId, writerToken, query);
    }
}
