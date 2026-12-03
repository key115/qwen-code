package com.alibaba.qwen.code.cli.protocol.message.assistant;

// 【補足】このファイルの役割: アシスタント（LLM）応答の本体を表す。Anthropic Messages API の
// レスポンスに近い形（id / role / model / content / stop_reason / usage）をしており、
// SDKAssistantMessage の "message" フィールドとして入れ子で受信される。
// content はテキスト・思考・ツール呼び出し・ツール結果などの ContentBlock のリストで、
// SessionEventSimpleConsumers.onAssistantMessage() がこのリストを走査して処理する。

import java.util.List;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.qwen.code.cli.protocol.data.Usage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.block.ContentBlock;

/**
 * Represents an API assistant message.
 *
 *
 * 日本語
 * API 形式のアシスタントメッセージを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class APIAssistantMessage {
    /**
     * Message ID.
     *
     * 日本語
     * メッセージ ID。
     */
    private String id;
    /**
     * Message type.
     *
     * 日本語
     * メッセージの種類。
     */
    private String type = "message";
    /**
     * Message role.
     *
     * 日本語
     * メッセージのロール。
     */
    private String role = "assistant";
    /**
     * Message model.
     *
     * 日本語
     * メッセージに指定されたモデル。
     */
    private String model;
    /**
     * Message content.
     *
     * 日本語
     * メッセージの内容。
     */
    private List<ContentBlock<?>> content;

    /**
     * Stop reason.
     *
     * 日本語
     * 停止理由（モデルが生成を止めた理由。例: end_turn、max_tokens、tool_use）。
     */
    @JSONField(name = "stop_reason")
    private String stopReason;
    /**
     * Usage information.
     *
     * 日本語
     * 使用量の情報。
     */
    private Usage usage;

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
     * Gets the message type.
     *
     *
     * 日本語
     * メッセージの種類を取得する。
     * @return The message type
     *
     * メッセージの種類
     */
    public String getType() {
        return type;
    }

    /**
     * Sets the message type.
     *
     *
     * 日本語
     * メッセージの種類を設定する。
     * @param type The message type
     *
     * メッセージの種類
     */
    public void setType(String type) {
        this.type = type;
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

    /**
     * Gets the stop reason.
     *
     *
     * 日本語
     * 停止理由を取得する。
     * @return The stop reason
     *
     * 停止理由
     */
    public String getStopReason() {
        return stopReason;
    }

    /**
     * Sets the stop reason.
     *
     *
     * 日本語
     * 停止理由を設定する。
     * @param stopReason The stop reason
     *
     * 停止理由
     */
    public void setStopReason(String stopReason) {
        this.stopReason = stopReason;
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
     * Gets the message content.
     *
     *
     * 日本語
     * メッセージの内容を取得する。
     * @return The message content
     *
     * メッセージの内容
     */
    public List<ContentBlock<?>> getContent() {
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
    public void setContent(List<ContentBlock<?>> content) {
        this.content = content;
    }
}
