package com.alibaba.qwen.code.cli.protocol.message;

import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a user message in the SDK protocol.
 *
 *
 * 日本語
 * SDK プロトコルのユーザーメッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "user")
public class SDKUserMessage extends MessageBase {
    /**
     * The UUID of the message.
     *
     * 日本語
     * メッセージの UUID。
     */
    private String uuid;

    /**
     * The session ID.
     *
     * 日本語
     * セッション ID。
     */
    @JSONField(name = "session_id")
    private String sessionId;
    /**
     * The API user message.
     *
     * 日本語
     * API 形式のユーザーメッセージ。
     */
    private final APIUserMessage message = new APIUserMessage();

    /**
     * The parent tool use ID.
     *
     * 日本語
     * 親のツール呼び出し ID。
     */
    @JSONField(name = "parent_tool_use_id")
    private String parentToolUseId;
    /**
     * Additional options.
     *
     * 日本語
     * 追加オプション。
     */
    private Map<String, String> options;

    /**
     * Creates a new SDKUserMessage instance and sets the type to "user".
     *
     * 日本語
     * SDKUserMessage インスタンスを作成し、メッセージの種類を "user" に設定する。
     */
    public SDKUserMessage() {
        super();
        this.setType("user");
    }

    /**
     * Gets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを取得する。
     * @return The UUID of the message
     *
     * メッセージの UUID
     */
    public String getUuid() {
        return uuid;
    }

    /**
     * Sets the UUID of the message.
     *
     *
     * 日本語
     * メッセージの UUIDを設定する。
     * @param uuid The UUID of the message
     *
     * メッセージの UUID
     */
    public void setUuid(String uuid) {
        this.uuid = uuid;
    }

    /**
     * Gets the session ID.
     *
     *
     * 日本語
     * セッション IDを取得する。
     * @return The session ID
     *
     * セッション ID
     */
    public String getSessionId() {
        return sessionId;
    }

    /**
     * Sets the session ID.
     *
     *
     * 日本語
     * セッション IDを設定する。
     * @param sessionId The session ID
     *
     * セッション ID
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SDKUserMessage setSessionId(String sessionId) {
        this.sessionId = sessionId;
        return this;
    }

    /**
     * Sets the content of the message.
     *
     *
     * 日本語
     * メッセージの内容を設定する。
     * @param content The content of the message
     *
     * メッセージの内容
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SDKUserMessage setContent(String content) {
        message.setContent(content);
        return this;
    }

    /**
     * Gets the content of the message.
     *
     *
     * 日本語
     * メッセージの内容を取得する。
     * @return The content of the message
     *
     * メッセージの内容
     */
    public String getContent() {
        return message.getContent();
    }

    /**
     * Gets the parent tool use ID.
     *
     *
     * 日本語
     * 親のツール呼び出し IDを取得する。
     * @return The parent tool use ID
     *
     * 親のツール呼び出し ID
     */
    public String getParentToolUseId() {
        return parentToolUseId;
    }

    /**
     * Sets the parent tool use ID.
     *
     *
     * 日本語
     * 親のツール呼び出し IDを設定する。
     * @param parentToolUseId The parent tool use ID
     *
     * 親のツール呼び出し ID
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SDKUserMessage setParentToolUseId(String parentToolUseId) {
        this.parentToolUseId = parentToolUseId;
        return this;
    }

    /**
     * Gets the additional options.
     *
     *
     * 日本語
     * 追加オプションを取得する。
     * @return The additional options
     *
     * 追加オプション
     */
    public Map<String, String> getOptions() {
        return options;
    }

    /**
     * Sets the additional options.
     *
     *
     * 日本語
     * 追加オプションを設定する。
     * @param options The additional options
     *
     * 追加オプション
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    public SDKUserMessage setOptions(Map<String, String> options) {
        this.options = options;
        return this;
    }

    /**
     * Represents the API user message.
     *
     * 日本語
     * API 形式のユーザーメッセージを表す。
     */
    public static class APIUserMessage {
        /**
         * User role.
         *
         * 日本語
         * ユーザーのロール。
         */
        private String role = "user";
        /**
         * Message content.
         *
         * 日本語
         * メッセージの内容。
         */
        private String content;

        /**
         * Gets the user role.
         *
         *
         * 日本語
         * ユーザーのロールを取得する。
         * @return The user role
         *
         * ユーザーのロール
         */
        public String getRole() {
            return role;
        }

        /**
         * Sets the user role.
         *
         *
         * 日本語
         * ユーザーのロールを設定する。
         * @param role The user role
         *
         * ユーザーのロール
         */
        public void setRole(String role) {
            this.role = role;
        }

        /**
         * Gets the message content.
         *
         *
         * 日本語
         * メッセージの内容を取得する。
         * @return The message content
         *
         * メッセージの内容
         */
        public String getContent() {
            return content;
        }

        /**
         * Sets the message content.
         *
         *
         * 日本語
         * メッセージの内容を設定する。
         * @param content The message content
         *
         * メッセージの内容
         */
        public void setContent(String content) {
            this.content = content;
        }
    }
}
