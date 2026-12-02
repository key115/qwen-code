package com.alibaba.qwen.code.cli.protocol.data;

import com.alibaba.fastjson2.JSON;

/**
 * Represents usage information for an assistant message.
 *
 *
 * 日本語
 * アシスタントメッセージの使用量を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class AssistantUsage {
    /**
     * The ID of the message.
     *
     * 日本語
     * メッセージ ID。
     */
    String messageId;
    /**
     * The usage information.
     *
     * 日本語
     * 使用量の情報。
     */
    Usage usage;

    /**
     * Gets the message ID.
     *
     *
     * 日本語
     * メッセージ IDを取得する。
     * @return The message ID
     *
     * メッセージ ID
     */
    public String getMessageId() {
        return messageId;
    }

    /**
     * Sets the message ID.
     *
     *
     * 日本語
     * メッセージ IDを設定する。
     * @param messageId The message ID
     *
     * メッセージ ID
     */
    public void setMessageId(String messageId) {
        this.messageId = messageId;
    }

    /**
     * Gets the usage information.
     *
     *
     * 日本語
     * 使用量の情報を取得する。
     * @return The usage information
     *
     * 使用量の情報
     */
    public Usage getUsage() {
        return usage;
    }

    /**
     * Sets the usage information.
     *
     *
     * 日本語
     * 使用量の情報を設定する。
     * @param usage The usage information
     *
     * 使用量の情報
     */
    public void setUsage(Usage usage) {
        this.usage = usage;
    }

    /**
     * Constructs a new AssistantUsage instance.
     *
     *
     * 日本語
     * AssistantUsage インスタンスを作成する。
     * @param messageId The message ID
     *
     * メッセージ ID
     * @param usage The usage information
     *
     * 使用量の情報
     */
    public AssistantUsage(String messageId, Usage usage) {
        this.messageId = messageId;
        this.usage = usage;
    }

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
}
