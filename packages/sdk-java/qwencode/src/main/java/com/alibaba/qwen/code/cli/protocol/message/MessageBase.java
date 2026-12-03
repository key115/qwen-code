package com.alibaba.qwen.code.cli.protocol.message;

// 【補足】このファイルの役割: Qwen Code CLI が標準出力に流す JSON メッセージ（stream-json 形式）を
// Java 側で受け取るための共通基底クラス。全メッセージが持つ "type"（種類）と "message_id" を保持する。
// SDKAssistantMessage などのサブクラスがこれを継承し、Session.java が CLI からの 1 行 JSON を
// fastjson2 で各サブクラスへ変換（jsonObject.to(...)）して利用する。
// @JSONType(typeKey = "type") は「JSON の type フィールドの値で具象クラスを選ぶ」という fastjson2 の設定
// （Jackson の @JsonTypeInfo に相当）。alphabetic = false はフィールドをアルファベット順に並べ替えない指定。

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

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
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

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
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
