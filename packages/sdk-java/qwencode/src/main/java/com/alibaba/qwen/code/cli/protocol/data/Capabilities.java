package com.alibaba.qwen.code.cli.protocol.data;

import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Represents the capabilities of the Qwen Code CLI.
 *
 *
 * 日本語
 * Qwen Code CLI の対応機能を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class Capabilities {
    /**
     * Whether the CLI can handle can_use_tool requests.
     *
     * 日本語
     * CLI が can_use_tool 要求を処理できるかどうか。
     */
    @JSONField(name = "can_handle_can_use_tool")
    boolean canHandleCanUseTool;

    /**
     * Whether the CLI can handle hook callbacks.
     *
     * 日本語
     * CLI がフックのコールバックを処理できるかどうか。
     */
    @JSONField(name = "can_handle_hook_callback")
    boolean canHandleHookCallback;

    /**
     * Whether the CLI can set permission mode.
     *
     * 日本語
     * CLI が権限モードを設定できるかどうか。
     */
    @JSONField(name = "can_set_permission_mode")
    boolean canSetPermissionMode;

    /**
     * Whether the CLI can set the model.
     *
     * 日本語
     * CLI がモデルを設定できるかどうか。
     */
    @JSONField(name = "can_set_model")
    boolean canSetModel;

    /**
     * Whether the CLI can handle MCP messages.
     *
     * 日本語
     * CLI が MCP メッセージを処理できるかどうか。
     */
    @JSONField(name = "can_handle_mcp_message")
    boolean canHandleMcpMessage;

    /**
     * Checks if the CLI can handle can_use_tool requests.
     *
     *
     * 日本語
     * CLI が can_use_tool 要求を処理できるかどうかを確認する。
     * @return true if the CLI can handle can_use_tool requests, false otherwise
     *
     * CLI が can_use_tool 要求を処理できる場合は true、それ以外は false
     */
    public boolean isCanHandleCanUseTool() {
        return canHandleCanUseTool;
    }

    /**
     * Sets whether the CLI can handle can_use_tool requests.
     *
     *
     * 日本語
     * CLI が can_use_tool 要求を処理できるかどうかを設定する。
     * @param canHandleCanUseTool Whether the CLI can handle can_use_tool requests
     *
     * CLI が can_use_tool 要求を処理できるかどうか
     */
    public void setCanHandleCanUseTool(boolean canHandleCanUseTool) {
        this.canHandleCanUseTool = canHandleCanUseTool;
    }

    /**
     * Checks if the CLI can handle hook callbacks.
     *
     *
     * 日本語
     * CLI がフックのコールバックを処理できるかどうかを確認する。
     * @return true if the CLI can handle hook callbacks, false otherwise
     *
     * CLI がフックのコールバックを処理できる場合は true、それ以外は false
     */
    public boolean isCanHandleHookCallback() {
        return canHandleHookCallback;
    }

    /**
     * Sets whether the CLI can handle hook callbacks.
     *
     *
     * 日本語
     * CLI がフックのコールバックを処理できるかどうかを設定する。
     * @param canHandleHookCallback Whether the CLI can handle hook callbacks
     *
     * CLI がフックのコールバックを処理できるかどうか
     */
    public void setCanHandleHookCallback(boolean canHandleHookCallback) {
        this.canHandleHookCallback = canHandleHookCallback;
    }

    /**
     * Checks if the CLI can set permission mode.
     *
     *
     * 日本語
     * CLI が権限モードを設定できるかどうかを確認する。
     * @return true if the CLI can set permission mode, false otherwise
     *
     * CLI が権限モードを設定できる場合は true、それ以外は false
     */
    public boolean isCanSetPermissionMode() {
        return canSetPermissionMode;
    }

    /**
     * Sets whether the CLI can set permission mode.
     *
     *
     * 日本語
     * CLI が権限モードを設定できるかどうかを設定する。
     * @param canSetPermissionMode Whether the CLI can set permission mode
     *
     * CLI が権限モードを設定できるかどうか
     */
    public void setCanSetPermissionMode(boolean canSetPermissionMode) {
        this.canSetPermissionMode = canSetPermissionMode;
    }

    /**
     * Checks if the CLI can set the model.
     *
     *
     * 日本語
     * CLI がモデルを設定できるかどうかを確認する。
     * @return true if the CLI can set the model, false otherwise
     *
     * CLI がモデルを設定できる場合は true、それ以外は false
     */
    public boolean isCanSetModel() {
        return canSetModel;
    }

    /**
     * Sets whether the CLI can set the model.
     *
     *
     * 日本語
     * CLI がモデルを設定できるかどうかを設定する。
     * @param canSetModel Whether the CLI can set the model
     *
     * CLI がモデルを設定できるかどうか
     */
    public void setCanSetModel(boolean canSetModel) {
        this.canSetModel = canSetModel;
    }

    /**
     * Checks if the CLI can handle MCP messages.
     *
     *
     * 日本語
     * CLI が MCP メッセージを処理できるかどうかを確認する。
     * @return true if the CLI can handle MCP messages, false otherwise
     *
     * CLI が MCP メッセージを処理できる場合は true、それ以外は false
     */
    public boolean isCanHandleMcpMessage() {
        return canHandleMcpMessage;
    }

    /**
     * Sets whether the CLI can handle MCP messages.
     *
     *
     * 日本語
     * CLI が MCP メッセージを処理できるかどうかを設定する。
     * @param canHandleMcpMessage Whether the CLI can handle MCP messages
     *
     * CLI が MCP メッセージを処理できるかどうか
     */
    public void setCanHandleMcpMessage(boolean canHandleMcpMessage) {
        this.canHandleMcpMessage = canHandleMcpMessage;
    }
}
