package com.alibaba.qwen.code.cli.protocol.data;

import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Represents a permission denial from the CLI.
 *
 *
 * 日本語
 * CLI による権限要求の拒否を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class CLIPermissionDenial {
    /**
     * The name of the denied tool.
     *
     * 日本語
     * 実行を拒否されたツールの名前。
     */
    @JSONField(name = "tool_name")
    private String toolName;

    /**
     * The ID of the denied tool use.
     *
     * 日本語
     * 実行を拒否されたツール呼び出しの ID。
     */
    @JSONField(name = "tool_use_id")
    private String toolUseId;

    /**
     * The input for the denied tool.
     *
     * 日本語
     * 実行を拒否されたツールへの入力。
     */
    @JSONField(name = "tool_input")
    private Object toolInput;

    /**
     * Gets the name of the denied tool.
     *
     *
     * 日本語
     * 実行を拒否されたツールの名前を取得する。
     * @return The name of the denied tool
     *
     * 実行を拒否されたツールの名前
     */
    public String getToolName() {
        return toolName;
    }

    /**
     * Sets the name of the denied tool.
     *
     *
     * 日本語
     * 実行を拒否されたツールの名前を設定する。
     * @param toolName The name of the denied tool
     *
     * 実行を拒否されたツールの名前
     */
    public void setToolName(String toolName) {
        this.toolName = toolName;
    }

    /**
     * Gets the ID of the denied tool use.
     *
     *
     * 日本語
     * 実行を拒否されたツール呼び出しの IDを取得する。
     * @return The ID of the denied tool use
     *
     * 実行を拒否されたツール呼び出しの ID
     */
    public String getToolUseId() {
        return toolUseId;
    }

    /**
     * Sets the ID of the denied tool use.
     *
     *
     * 日本語
     * 実行を拒否されたツール呼び出しの IDを設定する。
     * @param toolUseId The ID of the denied tool use
     *
     * 実行を拒否されたツール呼び出しの ID
     */
    public void setToolUseId(String toolUseId) {
        this.toolUseId = toolUseId;
    }

    /**
     * Gets the input for the denied tool.
     *
     *
     * 日本語
     * 実行を拒否されたツールへの入力を取得する。
     * @return The input for the denied tool
     *
     * 実行を拒否されたツールへの入力
     */
    public Object getToolInput() {
        return toolInput;
    }

    /**
     * Sets the input for the denied tool.
     *
     *
     * 日本語
     * 実行を拒否されたツールへの入力を設定する。
     * @param toolInput The input for the denied tool
     *
     * 実行を拒否されたツールへの入力
     */
    public void setToolInput(Object toolInput) {
        this.toolInput = toolInput;
    }
}
