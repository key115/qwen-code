package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

import com.alibaba.fastjson2.annotation.JSONField;

/**
 * Represents an annotation for a content block.
 *
 *
 * 日本語
 * コンテンツブロックの注釈を表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class Annotation {
    /**
     * The annotation type.
     *
     * 日本語
     * 注釈の種類。
     */
    @JSONField(name = "type")
    private String type;

    /**
     * The annotation value.
     *
     * 日本語
     * 注釈の値。
     */
    @JSONField(name = "value")
    private String value;

    /**
     * Gets the annotation type.
     *
     *
     * 日本語
     * 注釈の種類を取得する。
     * @return The annotation type
     *
     * 注釈の種類
     */
    public String getType() {
        return type;
    }

    /**
     * Sets the annotation type.
     *
     *
     * 日本語
     * 注釈の種類を設定する。
     * @param type The annotation type
     *
     * 注釈の種類
     */
    public void setType(String type) {
        this.type = type;
    }

    /**
     * Gets the annotation value.
     *
     *
     * 日本語
     * 注釈の値を取得する。
     * @return The annotation value
     *
     * 注釈の値
     */
    public String getValue() {
        return value;
    }

    /**
     * Sets the annotation value.
     *
     *
     * 日本語
     * 注釈の値を設定する。
     * @param value The annotation value
     *
     * 注釈の値
     */
    public void setValue(String value) {
        this.value = value;
    }
}
