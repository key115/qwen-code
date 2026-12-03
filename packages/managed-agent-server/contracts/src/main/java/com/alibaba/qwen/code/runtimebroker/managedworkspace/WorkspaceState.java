package com.alibaba.qwen.code.runtimebroker.managedworkspace;

// 【補足】このファイルの役割: Workspace Registry 上のライフサイクル状態。wireName は API の JSON や DB に
// 書き出すときの小文字表記（Enum の name() の大文字表記とは別に固定し、外部形式を Java 名から切り離す）。
// ACTIVE（稼働中）→ DRAINING（既存 Session の終了待ち、新規受付停止）→ REMOVED（削除済み）と遷移する想定。

/** Registry lifecycle state. Only {@link #ACTIVE} accepts new Sessions. （Registry のライフサイクル状態。新規 Session を受け付けるのは {@link #ACTIVE} のみ。） */
public enum WorkspaceState {
    ACTIVE("active"),
    DRAINING("draining"),
    REMOVED("removed");

    private final String wireName;

    WorkspaceState(String wireName) {
        this.wireName = wireName;
    }

    public String wireName() {
        return wireName;
    }
}
