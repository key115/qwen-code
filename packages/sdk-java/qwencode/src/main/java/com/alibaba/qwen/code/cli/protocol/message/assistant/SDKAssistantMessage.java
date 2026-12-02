package com.alibaba.qwen.code.cli.protocol.message.assistant;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.message.MessageBase;

/**
 * Represents an SDK assistant message.
 *
 *
 * 日本語
 * SDK のアシスタントメッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "assistant")
public class SDKAssistantMessage extends MessageBase {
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
     * The API assistant message.
     *
     * 日本語
     * API 形式のアシスタントメッセージ。
     */
    private APIAssistantMessage message;

    /**
     * The parent tool use ID.
     *
     * 日本語
     * 親のツール呼び出し ID。
     */
    @JSONField(name = "parent_tool_use_id")
    private String parentToolUseId;

    /**
     * Creates a new SDKAssistantMessage instance and sets the type to "assistant".
     *
     * 日本語
     * SDKAssistantMessage インスタンスを作成し、メッセージの種類を "assistant" に設定する。
     */
    public SDKAssistantMessage() {
        super();
        this.type = "assistant";
    }

    /** {@inheritDoc} */
    @Override
    public String getMessageId() {
        return this.getUuid();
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
     */
    public void setSessionId(String sessionId) {
        this.sessionId = sessionId;
    }

    /**
     * Gets the API assistant message.
     *
     *
     * 日本語
     * API 形式のアシスタントメッセージを取得する。
     * @return The API assistant message
     *
     * API 形式のアシスタントメッセージ
     */
    public APIAssistantMessage getMessage() {
        return message;
    }

    /**
     * Sets the API assistant message.
     *
     *
     * 日本語
     * API 形式のアシスタントメッセージを設定する。
     * @param message The API assistant message
     *
     * API 形式のアシスタントメッセージ
     */
    public void setMessage(APIAssistantMessage message) {
        this.message = message;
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
     */
    public void setParentToolUseId(String parentToolUseId) {
        this.parentToolUseId = parentToolUseId;
    }
}
