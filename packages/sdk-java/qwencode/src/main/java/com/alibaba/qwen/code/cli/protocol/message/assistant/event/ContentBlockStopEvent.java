package com.alibaba.qwen.code.cli.protocol.message.assistant.event;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Represents a content block stop event during message streaming.
 *
 *
 * 日本語
 * メッセージのストリーミング中にコンテンツブロックの終了を知らせるイベントを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "content_block_stop")
public class ContentBlockStopEvent extends StreamEvent{
    /**
     * The index of the content block.
     *
     * 日本語
     * コンテンツブロックのインデックス。
     */
    Long index;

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
    public Long getIndex() {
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
    public void setIndex(Long index) {
        this.index = index;
    }
}
