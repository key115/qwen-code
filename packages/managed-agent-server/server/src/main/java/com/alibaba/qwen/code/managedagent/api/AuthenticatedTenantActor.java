package com.alibaba.qwen.code.managedagent.api;

import java.security.Principal;

/** Supplied by a trusted authentication adapter, never from request headers. （信頼済みの認証アダプターから渡される。リクエストヘッダーからは取得しない。） */
public interface AuthenticatedTenantActor extends Principal {
    String tenantId();

    String actorId();
}
