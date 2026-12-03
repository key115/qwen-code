package com.alibaba.acp.sdk.protocol.domain.tool;

import com.alibaba.fastjson2.annotation.JSONField;

// 【補足】このファイルの役割: ツール呼び出しの実行状態。ToolCallUpdate の status で使う。
// 通常は PENDING → IN_PROGRESS → COMPLETED / FAILED の順に遷移する。
public enum ToolCallStatus {
    // PENDING: 入力（引数）がまだストリーミング中、または承認待ちのため、まだ実行を開始していない。
    @JSONField(name = "pending", label = "The tool call hasn't started running yet because the input is either\nstreaming or we're awaiting approval.")
    PENDING,

    // IN_PROGRESS: 実行している。
    @JSONField(name = "in_progress", label = "The tool call is currently running.")
    IN_PROGRESS,

    // COMPLETED: 正常に完了した。
    @JSONField(name = "completed", label = "The tool call completed successfully.")
    COMPLETED,

    // FAILED: エラーで失敗した。
    @JSONField(name = "failed", label = "The tool call failed with an error.")
    FAILED;
}
