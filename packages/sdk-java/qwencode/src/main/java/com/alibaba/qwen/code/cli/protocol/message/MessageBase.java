package com.alibaba.qwen.code.cli.protocol.message;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Base class for messages in the Qwen Code protocol.
 *
 *
 * 日本語
 * Qwen Code プロトコルのメッセージの基底クラス。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(alphabetic = false, typeKey = "type", typeName = "MessageBase")
public class MessageBase implements Message{
    /**
     * The type of the message.
     *
     * 日本語
     * メッセージの種類。
     */
    protected String type;

    /**
     * The ID of the message.
     *
     * 日本語
     * メッセージ ID。
     */
    @JSONField(name = "message_id")
    protected String messageId;

    /**
     * <p>toString.</p>
     *
     *
     * 日本語
     * <p>このオブジェクトを JSON 文字列に変換する。</p>
     * @return a {@link java.lang.String} object.
     *
     * {@link java.lang.String} オブジェクト。
     */
    public String toString() {
        return JSON.toJSONString(this);
    }

    /** {@inheritDoc} */
    @Override
    public String getType() {
        return type;
    }

    /**
     * Sets the type of the message.
     *
     *
     * 日本語
     * メッセージの種類を設定する。
     * @param type The type of the message
     *
     * メッセージの種類
     */
    public void setType(String type) {
        this.type = type;
    }

    /** {@inheritDoc} */
    @Override
    public String getMessageId() {
        return messageId;
    }

    /**
     * Sets the ID of the message.
     *
     *
     * 日本語
     * メッセージ IDを設定する。
     * @param messageId The ID of the message
     *
     * メッセージ ID
     */
    public void setMessageId(String messageId) {
        this.messageId = messageId;
    }
}
