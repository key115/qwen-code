package com.alibaba.acp.sdk.protocol.domain.session.update;

import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: セッションの現在モードが変わったことを知らせる session/update 通知
// （sessionUpdate = "current_mode_update"）。SetSessionModeRequest による変更や、
// エージェント自身によるモード切替（ToolKind.SWITCH_MODE）の結果として届く。
@JSONType(typeName = "current_mode_update")
public class CurrentModeUpdateSessionUpdate extends SessionUpdate {
    private String currentModeId;

    public CurrentModeUpdateSessionUpdate() {
        this.setSessionUpdate("current_mode_update");
    }

    public String getCurrentModeId() {
        return currentModeId;
    }

    public void setCurrentModeId(String currentModeId) {
        this.currentModeId = currentModeId;
    }
}
