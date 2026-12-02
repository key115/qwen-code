package com.alibaba.qwen.code.cli.protocol.message.assistant;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.message.MessageBase;
import com.alibaba.qwen.code.cli.protocol.message.assistant.event.StreamEvent;

/**
 * Represents a partial assistant message during streaming.
 *
 *
 * 日本語
 * ストリーミング中のアシスタントメッセージの一部を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "stream_event")
public class SDKPartialAssistantMessage extends MessageBase {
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
     * The stream event.
     *
     * 日本語
     * ストリームイベント。
     */
    private StreamEvent event;

    /**
     * The parent tool use ID.
     *
     * 日本語
     * 親のツール呼び出し ID。
     */
    @JSONField(name = "parent_tool_use_id")
    private String parentToolUseId;

    /**
     * Creates a new SDKPartialAssistantMessage instance and sets the type to "stream_event".
     *
     * 日本語
     * SDKPartialAssistantMessage インスタンスを作成し、メッセージの種類を "stream_event" に設定する。
     */
    public SDKPartialAssistantMessage() {
        super();
        this.type = "stream_event";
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
     * Gets the stream event.
     *
     *
     * 日本語
     * ストリームイベントを取得する。
     * @return The stream event
     *
     * ストリームイベント
     */
    public StreamEvent getEvent() {
        return event;
    }

    /**
     * Sets the stream event.
     *
     *
     * 日本語
     * ストリームイベントを設定する。
     * @param event The stream event
     *
     * ストリームイベント
     */
    public void setEvent(StreamEvent event) {
        this.event = event;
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
