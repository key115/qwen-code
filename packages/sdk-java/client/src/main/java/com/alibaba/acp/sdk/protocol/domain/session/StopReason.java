package com.alibaba.acp.sdk.protocol.domain.session;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: 1 ターン（session/prompt の処理）が終了した理由。
// PromptResponse の stopReason として返り、Session 側はこれを見てターン完了を判断する。
public enum StopReason {
    // END_TURN: ターンが正常に終了した。
    @JSONField(name = "end_turn", label = "The turn ended successfully.")
    END_TURN,

    // MAX_TOKENS: エージェントが最大トークン数に達したため終了した。
    @JSONField(name = "max_tokens", label = "The turn ended because the agent reached the maximum number of tokens.")
    MAX_TOKENS,

    // MAX_TURN_REQUESTS: ユーザーの入力から次の入力までに許されるエージェントのリクエスト（LLM 呼び出し）回数の上限に達したため終了した。
    @JSONField(name = "max_turn_requests", label = "The turn ended because the agent reached the maximum number of allowed\nagent requests between user turns.")
    MAX_TURN_REQUESTS,

    // REFUSAL: エージェントが続行を拒否したため終了した。このユーザープロンプト以降の内容は
    // 次のプロンプトに含まれないので、UI にもそれを反映すべき。
    @JSONField(name = "refusal", label = "The turn ended because the agent refused to continue. The user prompt\nand everything that comes after it won't be included in the next\nprompt, so this should be reflected in the UI.")
    REFUSAL,

    // CANCELLED: クライアントが `session/cancel` でターンを取り消した。
    // クライアントが session/cancel 通知を送った場合、取り消しによって内部処理で例外が起きても、
    // エージェントは必ずこの停止理由を返さなければならない（MUST）。エージェントはそれらの例外を捕捉し、
    // 取り消しが成功したことを示すこの応答を返すべきである。
    @JSONField(name = "cancelled", label = "The turn was cancelled by the client via `session/cancel`.\n\nThis stop reason MUST be returned when the client sends a `session/cancel`\nnotification, even if the cancellation causes exceptions in underlying operations.\nAgents should catch these exceptions and return this semantically meaningful\nresponse to confirm successful cancellation.")
    CANCELLED;
}
