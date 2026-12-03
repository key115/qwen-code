package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

// 【補足】このファイルの役割: アシスタント応答のうち、ユーザーに見せる普通のテキスト部分（type="text"）を表すブロック。
// ContentBlock を継承し、getContentOfAssistant() でテキスト本文を返す。

import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;

/**
 * Represents a text content block.
 *
 *
 * 日本語
 * テキストのコンテンツブロックを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "text")
public class TextBlock extends ContentBlock<String> implements TextAssistantContent {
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

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
    @Override
    public String getContentOfAssistant() {
        return text;
    }
}
