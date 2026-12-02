package com.alibaba.qwen.code.cli.protocol.message.assistant.event;

import com.alibaba.fastjson2.annotation.JSONType;

/**
 * Base class for stream events during message streaming.
 *
 *
 * 日本語
 * メッセージのストリーミング中に発生するイベントの基底クラス。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "StreamEvent",
        seeAlso = {MessageStartStreamEvent.class, MessageStopStreamEvent.class, ContentBlockStartEvent.class, ContentBlockStopEvent.class,
                ContentBlockDeltaEvent.class})
public class StreamEvent {
    /**
     * The type of the stream event.
     *
     * 日本語
     * ストリームイベントの種類。
     */
    protected String type;

    /**
     * Gets the type of the stream event.
     *
     *
     * 日本語
     * ストリームイベントの種類を取得する。
     * @return The type of the stream event
     *
     * ストリームイベントの種類
     */
    public String getType() {
        return type;
    }

    /**
     * Sets the type of the stream event.
     *
     *
     * 日本語
     * ストリームイベントの種類を設定する。
     * @param type The type of the stream event
     *
     * ストリームイベントの種類
     */
    public void setType(String type) {
        this.type = type;
    }
}
