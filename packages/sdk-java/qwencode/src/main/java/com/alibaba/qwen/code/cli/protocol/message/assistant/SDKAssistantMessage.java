package com.alibaba.qwen.code.cli.protocol.message.assistant;

// 【補足】このファイルの役割: CLI から届く type="assistant" のメッセージを表す SDK 側のクラス。
// Session.java で jsonObject.to(SDKAssistantMessage.class) により生成され、
// SessionEventConsumers.onAssistantMessage() などのイベントハンドラーへ渡される。
// 実際の応答内容は入れ子の APIAssistantMessage（message フィールド）に入っており、
// このクラス自体は uuid / session_id / parent_tool_use_id といった「どのセッションの・どの呼び出しの応答か」
// を示すメタ情報を持つ。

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

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
    // 【補足】このクラスでは message_id フィールドではなく uuid をメッセージ ID として返す。
    // CLI の assistant メッセージは識別子を "uuid" で送ってくるため、基底クラスの getMessageId() を上書きしている。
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
