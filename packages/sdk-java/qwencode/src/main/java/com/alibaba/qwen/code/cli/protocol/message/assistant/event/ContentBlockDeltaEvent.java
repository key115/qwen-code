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

// 【補足】このファイルの役割:
// Qwen Code CLI が `--include-partial-messages` 相当のストリーミング出力で送ってくる
// `{"type":"stream_event","event":{"type":"content_block_delta", ...}}` の event 部分を表す Java クラス。
// LLM の応答はトークン単位で少しずつ届くため、「何番目のコンテンツブロック（index）に、
// どんな差分（delta）が追加されたか」を 1 イベントずつ受け取る。
// - JSON → Java の変換は fastjson2 が行い、@JSONType の typeKey/typeName で
//   "type" フィールドの値からサブクラス（text_delta / thinking_delta / input_json_delta）を自動選択する。
// - 親クラス StreamEvent の @JSONType(seeAlso=...) にこのクラスが登録されている。
// - 主な利用側: session/event/consumers/SessionEventSimpleConsumers.java の
//   部分メッセージ処理（instanceof ContentBlockDeltaEvent で判定し、delta の種類ごとに振り分ける）。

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
    // 【補足】seeAlso に列挙したサブクラスだけが、JSON の "type" 値を見て復元される。
    // 新しい delta 種別を追加する場合はここにも登録しないと、fastjson2 が正しいクラスを選べない。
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
         * 【補足】モデルが最終回答の前に出力する推論（thinking / reasoning）テキストの断片。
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

        // 【補足】partialJson は「ツール引数 JSON の途中までの断片」であることが多く、
        // 単独では JSON として完結していない場合がある。その場合 JSON.parseObject は例外を投げるため、
        // 呼び出し側は断片を連結して完結した後に解釈するか、失敗を許容する必要がある。【推測】
        @Override
        public Map<String, Object> getInput() {
            return JSON.parseObject(partialJson, new TypeReference<Map<String, Object>>() {});
        }
    }
}
