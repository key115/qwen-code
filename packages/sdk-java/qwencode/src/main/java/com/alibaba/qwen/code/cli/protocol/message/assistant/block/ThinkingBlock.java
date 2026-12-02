package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;

/**
 * Represents a thinking content block.
 *
 *
 * 日本語
 * 思考内容のコンテンツブロックを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "thinking")
public class ThinkingBlock extends ContentBlock<String> implements ThinkingAssistantContent {
    /**
     * The thinking content.
     *
     * 日本語
     * 思考内容。
     */
    private String thinking;
    /**
     * The signature.
     *
     * 日本語
     * 署名。
     */
    private String signature;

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

    /**
     * Gets the signature.
     *
     *
     * 日本語
     * 署名を取得する。
     * @return The signature
     *
     * 署名
     */
    public String getSignature() {
        return signature;
    }

    /**
     * Sets the signature.
     *
     *
     * 日本語
     * 署名を設定する。
     * @param signature The signature
     *
     * 署名
     */
    public void setSignature(String signature) {
        this.signature = signature;
    }

    /** {@inheritDoc} */
    @Override
    public String getContentOfAssistant() {
        return thinking;
    }
}
