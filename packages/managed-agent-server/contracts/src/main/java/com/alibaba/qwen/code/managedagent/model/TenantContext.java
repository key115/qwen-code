package com.alibaba.qwen.code.managedagent.model;

import com.alibaba.qwen.code.managedagent.exception.ManagedAgentException;

// 【補足】このファイルの役割: 現在の HTTP リクエストが「どのテナント（利用組織）の、どの操作者（actor）からか」を表す値。
// server の TenantContextArgumentResolver が認証情報から生成し、コントローラーのメソッド引数として注入される
// （Spring MVC の HandlerMethodArgumentResolver の仕組み）。全てのストア操作は tenantId で範囲を絞る（マルチテナント分離）。
// actorId は信頼できる操作者を特定できない場合に null になりうる。
public record TenantContext(String tenantId, String actorId) {
    // 【補足】操作者が必須の API で使う。actorId が無ければ 401 actor_required を投げる。
    public String requireActorId() {
        if (actorId == null) {
            throw new ManagedAgentException(401,
                    "actor_required", "A trusted actor is required.");
        }
        return actorId;
    }
}
