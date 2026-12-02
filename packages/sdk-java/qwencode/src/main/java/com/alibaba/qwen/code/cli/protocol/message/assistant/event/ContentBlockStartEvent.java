package com.alibaba.qwen.code.cli.protocol.message.assistant.event;

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.message.assistant.block.ContentBlock;

/**
 * Represents a content block start event during message streaming.
 *
 *
 * 日本語
 * メッセージのストリーミング中にコンテンツブロックの開始を知らせるイベントを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "content_block_start")
public class ContentBlockStartEvent extends StreamEvent{
    /**
     * The index of the content block.
     *
     * 日本語
     * コンテンツブロックのインデックス。
     */
    private int index;

    /**
     * The content block that is starting.
     *
     * 日本語
     * 開始するコンテンツブロック。
     */
    @JSONField(name = "content_block")
    private ContentBlock contentBlock;
}
