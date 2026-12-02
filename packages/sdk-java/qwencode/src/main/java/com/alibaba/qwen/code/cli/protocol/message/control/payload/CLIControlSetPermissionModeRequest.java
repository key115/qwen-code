package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a control request to set the permission mode in the CLI.
 *
 *
 * 日本語
 * CLI の権限モードを設定する制御要求を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "set_permission_mode")
public class CLIControlSetPermissionModeRequest extends ControlRequestPayload {
    public CLIControlSetPermissionModeRequest() {
        super();
        setSubtype("set_permission_mode");
    }

    /**
     * The permission mode to set.
     *
     * 日本語
     * 設定する権限モード。
     */
    String mode;

    /**
     * Gets the permission mode to set.
     *
     *
     * 日本語
     * 設定する権限モードを取得する。
     * @return The permission mode to set
     *
     * 設定する権限モード
     */
    public String getMode() {
        return mode;
    }

    /**
     * Sets the permission mode to set.
     *
     *
     * 日本語
     * 設定する権限モードを設定する。
     * @param mode The permission mode to set
     *
     * 設定する権限モード
     */
    public void setMode(String mode) {
        this.mode = mode;
    }
}
