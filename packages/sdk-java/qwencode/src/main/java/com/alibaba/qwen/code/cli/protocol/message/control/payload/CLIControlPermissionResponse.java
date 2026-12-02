package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior;

/**
 * Represents a control permission response from the CLI.
 *
 *
 * 日本語
 * CLI から届く権限の確認要求への応答を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "can_use_tool")
public class CLIControlPermissionResponse extends ControlResponsePayload {
    public CLIControlPermissionResponse() {
        super();
        this.subtype = "can_use_tool";
    }

    /**
     * The behavior for the permission request.
     *
     * 日本語
     * 権限の確認要求に対する判断。
     */
    @JSONField(unwrapped = true)
    Behavior behavior;

    /**
     * Gets the behavior for the permission request.
     *
     *
     * 日本語
     * 権限の確認要求に対する判断を取得する。
     * @return The behavior for the permission request
     *
     * 権限の確認要求に対する判断
     */
    public Behavior getBehavior() {
        return behavior;
    }

    /**
     * Sets the behavior for the permission request.
     *
     *
     * 日本語
     * 権限の確認要求に対する判断を設定する。
     * @param behavior The behavior for the permission request
     *
     * 権限の確認要求に対する判断
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public CLIControlPermissionResponse setBehavior(Behavior behavior) {
        this.behavior = behavior;
        return this;
    }
}
