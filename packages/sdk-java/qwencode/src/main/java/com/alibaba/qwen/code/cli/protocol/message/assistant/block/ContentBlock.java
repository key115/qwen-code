package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

// 【補足】このファイルの役割: アシスタント応答の content 配列に入る各要素（ブロック）の抽象基底クラス。
// JSON の "type" 値（text / thinking / tool_use / tool_result）に応じて、fastjson2 が
// seeAlso に列挙したサブクラス（TextBlock など）を自動的に選んでデシリアライズする（多態デシリアライズ）。
// 型パラメータ <C> は getContentOfAssistant() が返すコンテンツの型（Java のジェネリクスと同じ）。

import java.util.List;

import com.alibaba.fastjson2.JSON;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;

/**
 * Abstract base class for content blocks in assistant messages.
 *
 *
 * 日本語
 * アシスタントメッセージのコンテンツブロックを表す抽象基底クラス。
 * @param <C> The type of content
 *
 * コンテンツの型
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "ContentBlock", seeAlso = { TextBlock.class, ToolResultBlock.class, ThinkingBlock.class, ToolUseBlock.class })
public abstract class ContentBlock<C> implements AssistantContent<C> {
    /**
     * The type of the content block.
     *
     * 日本語
     * コンテンツブロックの種類。
     */
    protected String type;
    /**
     * List of annotations.
     *
     * 日本語
     * 注釈の一覧。
     */
    protected List<Annotation> annotations;
    /**
     * The message ID.
     *
     * 日本語
     * メッセージ ID。
     */
    protected String messageId;

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
    @Override
    public String getType() {
        return type;
    }

    /**
     * Sets the type of the content block.
     *
     *
     * 日本語
     * コンテンツブロックの種類を設定する。
     * @param type The type of the content block
     *
     * コンテンツブロックの種類
     */
    public void setType(String type) {
        this.type = type;
    }

    /**
     * Gets the list of annotations.
     *
     *
     * 日本語
     * 注釈の一覧を取得する。
     * @return The list of annotations
     *
     * 注釈の一覧
     */
    public List<Annotation> getAnnotations() {
        return annotations;
    }

    /**
     * Sets the list of annotations.
     *
     *
     * 日本語
     * 注釈の一覧を設定する。
     * @param annotations The list of annotations
     *
     * 注釈の一覧
     */
    public void setAnnotations(List<Annotation> annotations) {
        this.annotations = annotations;
    }

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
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
