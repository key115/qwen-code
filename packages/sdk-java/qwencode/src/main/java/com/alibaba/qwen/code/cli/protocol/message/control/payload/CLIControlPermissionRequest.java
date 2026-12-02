package com.alibaba.qwen.code.cli.protocol.message.control.payload;

import java.util.List;
import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a control permission request to the CLI.
 *
 *
 * 日本語
 * CLI に送る権限の確認要求を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "subtype", typeName = "can_use_tool")
public class CLIControlPermissionRequest extends ControlRequestPayload {
    public CLIControlPermissionRequest() {
        super();
        this.subtype = "can_use_tool";
    }

    /**
     * The name of the tool requesting permission.
     *
     * 日本語
     * 権限を要求しているツールの名前。
     */
    @JSONField(name = "tool_name")
    private String toolName;

    /**
     * The ID of the tool use.
     *
     * 日本語
     * ツール呼び出しの ID。
     */
    @JSONField(name = "tool_use_id")
    private String toolUseId;

    /**
     * The input for the tool.
     *
     * 日本語
     * ツールへの入力。
     */
    private Map<String, Object> input;

    /**
     * List of permission suggestions.
     *
     * 日本語
     * 権限に関する選択肢の一覧。
     */
    @JSONField(name = "permission_suggestions")
    private List<PermissionSuggestion> permissionSuggestions;

    /**
     * The blocked path.
     *
     * 日本語
     * ブロックされたパス。
     */
    @JSONField(name = "blocked_path")
    private String blockedPath;

    /**
     * Gets the name of the tool requesting permission.
     *
     *
     * 日本語
     * 権限を要求しているツールの名前を取得する。
     * @return The name of the tool requesting permission
     *
     * 権限を要求しているツールの名前
     */
    public String getToolName() {
        return toolName;
    }

    /**
     * Sets the name of the tool requesting permission.
     *
     *
     * 日本語
     * 権限を要求しているツールの名前を設定する。
     * @param toolName The name of the tool requesting permission
     *
     * 権限を要求しているツールの名前
     */
    public void setToolName(String toolName) {
        this.toolName = toolName;
    }

    /**
     * Gets the ID of the tool use.
     *
     *
     * 日本語
     * ツール呼び出しの IDを取得する。
     * @return The ID of the tool use
     *
     * ツール呼び出しの ID
     */
    public String getToolUseId() {
        return toolUseId;
    }

    /**
     * Sets the ID of the tool use.
     *
     *
     * 日本語
     * ツール呼び出しの IDを設定する。
     * @param toolUseId The ID of the tool use
     *
     * ツール呼び出しの ID
     */
    public void setToolUseId(String toolUseId) {
        this.toolUseId = toolUseId;
    }

    /**
     * Gets the input for the tool.
     *
     *
     * 日本語
     * ツールへの入力を取得する。
     * @return The input for the tool
     *
     * ツールへの入力
     */
    public Map<String, Object> getInput() {
        return input;
    }

    /**
     * Sets the input for the tool.
     *
     *
     * 日本語
     * ツールへの入力を設定する。
     * @param input The input for the tool
     *
     * ツールへの入力
     */
    public void setInput(Map<String, Object> input) {
        this.input = input;
    }

    /**
     * Gets the list of permission suggestions.
     *
     *
     * 日本語
     * 権限に関する選択肢の一覧を取得する。
     * @return The list of permission suggestions
     *
     * 権限に関する選択肢の一覧
     */
    public List<PermissionSuggestion> getPermissionSuggestions() {
        return permissionSuggestions;
    }

    /**
     * Sets the list of permission suggestions.
     *
     *
     * 日本語
     * 権限に関する選択肢の一覧を設定する。
     * @param permissionSuggestions The list of permission suggestions
     *
     * 権限に関する選択肢の一覧
     */
    public void setPermissionSuggestions(
            List<PermissionSuggestion> permissionSuggestions) {
        this.permissionSuggestions = permissionSuggestions;
    }

    /**
     * Gets the blocked path.
     *
     *
     * 日本語
     * ブロックされたパスを取得する。
     * @return The blocked path
     *
     * ブロックされたパス
     */
    public String getBlockedPath() {
        return blockedPath;
    }

    /**
     * Sets the blocked path.
     *
     *
     * 日本語
     * ブロックされたパスを設定する。
     * @param blockedPath The blocked path
     *
     * ブロックされたパス
     */
    public void setBlockedPath(String blockedPath) {
        this.blockedPath = blockedPath;
    }

    /**
     * Represents a permission suggestion.
     *
     * 日本語
     * 権限に関する選択肢を表す。
     */
    public static class PermissionSuggestion {
        /**
         * The type of suggestion (allow, deny, modify).
         *
         * 日本語
         * 選択肢の種類（allow、deny、modify）。
         */
        private String type; // 'allow' | 'deny' | 'modify'
        /**
         * The label for the suggestion.
         *
         * 日本語
         * 選択肢のラベル。
         */
        private String label;
        /**
         * The description of the suggestion.
         *
         * 日本語
         * 選択肢の説明。
         */
        private String description;
        /**
         * The modified input.
         *
         * 日本語
         * 変更後の入力。
         */
        private Object modifiedInput;

        /**
         * Gets the type of suggestion.
         *
         *
         * 日本語
         * 選択肢の種類を取得する。
         * @return The type of suggestion
         *
         * 選択肢の種類
         */
        public String getType() {
            return type;
        }

        /**
         * Sets the type of suggestion.
         *
         *
         * 日本語
         * 選択肢の種類を設定する。
         * @param type The type of suggestion
         *
         * 選択肢の種類
         */
        public void setType(String type) {
            this.type = type;
        }

        /**
         * Gets the label for the suggestion.
         *
         *
         * 日本語
         * 選択肢のラベルを取得する。
         * @return The label for the suggestion
         *
         * 選択肢のラベル
         */
        public String getLabel() {
            return label;
        }

        /**
         * Sets the label for the suggestion.
         *
         *
         * 日本語
         * 選択肢のラベルを設定する。
         * @param label The label for the suggestion
         *
         * 選択肢のラベル
         */
        public void setLabel(String label) {
            this.label = label;
        }

        /**
         * Gets the description of the suggestion.
         *
         *
         * 日本語
         * 選択肢の説明を取得する。
         * @return The description of the suggestion
         *
         * 選択肢の説明
         */
        public String getDescription() {
            return description;
        }

        /**
         * Sets the description of the suggestion.
         *
         *
         * 日本語
         * 選択肢の説明を設定する。
         * @param description The description of the suggestion
         *
         * 選択肢の説明
         */
        public void setDescription(String description) {
            this.description = description;
        }

        /**
         * Gets the modified input.
         *
         *
         * 日本語
         * 変更後の入力を取得する。
         * @return The modified input
         *
         * 変更後の入力
         */
        public Object getModifiedInput() {
            return modifiedInput;
        }

        /**
         * Sets the modified input.
         *
         *
         * 日本語
         * 変更後の入力を設定する。
         * @param modifiedInput The modified input
         *
         * 変更後の入力
         */
        public void setModifiedInput(Object modifiedInput) {
            this.modifiedInput = modifiedInput;
        }
    }
}
