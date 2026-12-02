package com.alibaba.qwen.code.cli.protocol.message.assistant.event;

import java.util.Map;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.TypeReference;
import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;

/**
 * Represents a content block delta event during streaming.
 *
 *
 * 日本語
 * ストリーミング中のコンテンツブロックの差分イベントを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "content_block_delta")
public class ContentBlockDeltaEvent extends StreamEvent {
    /**
     * The index of the content block.
     *
     * 日本語
     * コンテンツブロックのインデックス。
     */
    private int index;
    /**
     * The content block delta.
     *
     * 日本語
     * コンテンツブロックの差分。
     */
    private ContentBlockDelta<?> delta;

    /**
     * Gets the index of the content block.
     *
     *
     * 日本語
     * コンテンツブロックのインデックスを取得する。
     * @return The index of the content block
     *
     * コンテンツブロックのインデックス
     */
    public int getIndex() {
        return index;
    }

    /**
     * Sets the index of the content block.
     *
     *
     * 日本語
     * コンテンツブロックのインデックスを設定する。
     * @param index The index of the content block
     *
     * コンテンツブロックのインデックス
     */
    public void setIndex(int index) {
        this.index = index;
    }

    /**
     * Gets the content block delta.
     *
     *
     * 日本語
     * コンテンツブロックの差分を取得する。
     * @return The content block delta
     *
     * コンテンツブロックの差分
     */
    public ContentBlockDelta<?> getDelta() {
        return delta;
    }

    /**
     * Sets the content block delta.
     *
     *
     * 日本語
     * コンテンツブロックの差分を設定する。
     * @param delta The content block delta
     *
     * コンテンツブロックの差分
     */
    public void setDelta(ContentBlockDelta<?> delta) {
        this.delta = delta;
    }

    /**
     * Abstract base class for content block deltas.
     *
     *
     * 日本語
     * コンテンツブロックの差分を表す抽象基底クラス。
     * @param <C> The type of content
     *
     * コンテンツの型
     */
    @JSONType(typeKey = "type", typeName = "ContentBlockDelta",
            seeAlso = {ContentBlockDeltaText.class, ContentBlockDeltaThinking.class, ContentBlockDeltaInputJson.class})
    public abstract static class ContentBlockDelta<C> implements AssistantContent<C> {
        /**
         * The type of the content block delta.
         *
         * 日本語
         * コンテンツブロックの差分の種類。
         */
        protected String type;
        /**
         * The message ID.
         *
         * 日本語
         * メッセージ ID。
         */
        protected String messageId;

        @Override
        public String getType() {
            return type;
        }

        /**
         * Sets the type of the content block delta.
         *
         *
         * 日本語
         * コンテンツブロックの差分の種類を設定する。
         * @param type The type of the content block delta
         *
         * コンテンツブロックの差分の種類
         */
        public void setType(String type) {
            this.type = type;
        }

        @Override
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

        public String toString() {
            return JSON.toJSONString(this);
        }
    }

    /**
     * Represents a text delta.
     *
     * 日本語
     * テキストの差分を表す。
     */
    @JSONType(typeKey = "type", typeName = "text_delta")
    public static class ContentBlockDeltaText extends ContentBlockDelta<String> implements TextAssistantContent {
        /**
         * The text content.
         *
         * 日本語
         * テキストの内容。
         */
        private String text;

        /**
         * Gets the text content.
         *
         *
         * 日本語
         * テキストの内容を取得する。
         * @return The text content
         *
         * テキストの内容
         */
        public String getText() {
            return text;
        }

        /**
         * Sets the text content.
         *
         *
         * 日本語
         * テキストの内容を設定する。
         * @param text The text content
         *
         * テキストの内容
         */
        public void setText(String text) {
            this.text = text;
        }

        @Override
        public String getContentOfAssistant() {
            return text;
        }
    }

    /**
     * Represents a thinking delta.
     *
     * 日本語
     * 思考内容の差分を表す。
     */
    @JSONType(typeKey = "type", typeName = "thinking_delta")
    public static class ContentBlockDeltaThinking extends ContentBlockDelta<String> implements ThinkingAssistantContent {
        /**
         * The thinking content.
         *
         * 日本語
         * 思考内容。
         */
        private String thinking;

        /**
         * Gets the thinking content.
         *
         *
         * 日本語
         * 思考内容を取得する。
         * @return The thinking content
         *
         * 思考内容
         */
        public String getThinking() {
            return thinking;
        }

        /**
         * Sets the thinking content.
         *
         *
         * 日本語
         * 思考内容を設定する。
         * @param thinking The thinking content
         *
         * 思考内容
         */
        public void setThinking(String thinking) {
            this.thinking = thinking;
        }

        @Override
        public String getContentOfAssistant() {
            return thinking;
        }
    }

    /**
     * Represents an input JSON delta.
     *
     * 日本語
     * ツールへの入力 JSON の差分を表す。
     */
    @JSONType(typeKey = "type", typeName = "input_json_delta")
    public static class ContentBlockDeltaInputJson extends ContentBlockDelta<Map<String, Object>> implements ToolUseAssistantContent {
        /**
         * The partial JSON content.
         *
         * 日本語
         * 受信済みの JSON 断片。
         */
        @JSONField(name = "partial_json")
        private String partialJson;

        /**
         * Gets the partial JSON content.
         *
         *
         * 日本語
         * 受信済みの JSON 断片を取得する。
         * @return The partial JSON content
         *
         * 受信済みの JSON 断片
         */
        public String getPartialJson() {
            return partialJson;
        }

        /**
         * Sets the partial JSON content.
         *
         *
         * 日本語
         * 受信済みの JSON 断片を設定する。
         * @param partialJson The partial JSON content
         *
         * 受信済みの JSON 断片
         */
        public void setPartialJson(String partialJson) {
            this.partialJson = partialJson;
        }

        @Override
        public Map<String, Object> getContentOfAssistant() {
            return getInput();
        }

        @Override
        public Map<String, Object> getInput() {
            return JSON.parseObject(partialJson, new TypeReference<Map<String, Object>>() {});
        }
    }
}
