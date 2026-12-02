package com.alibaba.qwen.code.cli.protocol.message;

/**
 * Represents a message in the Qwen Code protocol.
 *
 *
 * 日本語
 * Qwen Code プロトコルのメッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public interface Message {
    /**
     * Gets the type of the message.
     *
     *
     * 日本語
     * メッセージの種類を取得する。
     * @return The type of the message
     *
     * メッセージの種類
     */
    String getType();

    /**
     * Gets the ID of the message.
     *
     *
     * 日本語
     * メッセージ IDを取得する。
     * @return The ID of the message
     *
     * メッセージ ID
     */
    String getMessageId();
}
