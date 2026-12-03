package com.alibaba.acp.sdk.protocol.domain.session.update;

import java.util.List;

import com.alibaba.fastjson2.annotation.JSONType;

// 【補足】このファイルの役割: セッションで使えるコマンド（スラッシュコマンド等）の一覧が変わったことを知らせる
// session/update 通知（sessionUpdate = "available_commands_update"）。UI の補完候補などに使う。
@JSONType(typeName = "available_commands_update")
public class AvailableCommandsUpdateSessionUpdate extends SessionUpdate {
    private List<AvailableCommand> availableCommands;

    public AvailableCommandsUpdateSessionUpdate() {
        this.setSessionUpdate("available_commands_update");
    }

    public List<AvailableCommand> getAvailableCommands() {
        return availableCommands;
    }

    public void setAvailableCommands(List<AvailableCommand> availableCommands) {
        this.availableCommands = availableCommands;
    }
}
