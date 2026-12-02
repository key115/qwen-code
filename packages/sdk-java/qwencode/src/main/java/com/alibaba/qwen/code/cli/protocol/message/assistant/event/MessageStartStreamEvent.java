package com.alibaba.qwen.code.cli.protocol.message.assistant.event;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a message start event during message streaming.
 *
 *
 * 日本語
 * ストリーミングでメッセージの開始を知らせるイベントを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeName = "message_start")
public class MessageStartStreamEvent extends StreamEvent{
    /**
     * The message that is starting.
     *
     * 日本語
     * 受信を開始するメッセージ。
     */
    private Message message;

    /**
     * Represents the message information.
     *
     * 日本語
     * メッセージの情報を表す。
     */
    public static class Message {
        /**
         * Message ID.
         *
         * 日本語
         * メッセージ ID。
         */
        private String id;
        /**
         * Message role.
         *
         * 日本語
         * メッセージのロール。
         */
        private String role;
        /**
         * Message model.
         *
         * 日本語
         * メッセージに指定されたモデル。
         */
        private String model;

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
        public String getId() {
            return id;
        }

        /**
         * Sets the message ID.
         *
         *
         * 日本語
         * メッセージ IDを設定する。
         * @param id The message ID
         *
         * メッセージ ID
         */
        public void setId(String id) {
            this.id = id;
        }

        /**
         * Gets the message role.
         *
         *
         * 日本語
         * メッセージのロールを取得する。
         * @return The message role
         *
         * メッセージのロール
         */
        public String getRole() {
            return role;
        }

        /**
         * Sets the message role.
         *
         *
         * 日本語
         * メッセージのロールを設定する。
         * @param role The message role
         *
         * メッセージのロール
         */
        public void setRole(String role) {
            this.role = role;
        }

        /**
         * Gets the message model.
         *
         *
         * 日本語
         * メッセージに指定されたモデルを取得する。
         * @return The message model
         *
         * メッセージに指定されたモデル
         */
        public String getModel() {
            return model;
        }

        /**
         * Sets the message model.
         *
         *
         * 日本語
         * メッセージに指定されたモデルを設定する。
         * @param model The message model
         *
         * メッセージに指定されたモデル
         */
        public void setModel(String model) {
            this.model = model;
        }
    }

    /**
     * Gets the message that is starting.
     *
     *
     * 日本語
     * 受信を開始するメッセージを取得する。
     * @return The message that is starting
     *
     * 受信を開始するメッセージ
     */
    public Message getMessage() {
        return message;
    }

    /**
     * Sets the message that is starting.
     *
     *
     * 日本語
     * 受信を開始するメッセージを設定する。
     * @param message The message that is starting
     *
     * 受信を開始するメッセージ
     */
    public void setMessage(Message message) {
        this.message = message;
    }
}
