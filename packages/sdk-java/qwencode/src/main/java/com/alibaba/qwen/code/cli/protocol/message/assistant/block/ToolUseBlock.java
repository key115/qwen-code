package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

import java.util.Collections;
import java.util.List;
import java.util.Map;

import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;

/**
 * Represents a tool use content block.
 *
 *
 * 日本語
 * ツール呼び出しのコンテンツブロックを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "tool_use")
public class ToolUseBlock extends ContentBlock<Map<String, Object>> implements ToolUseAssistantContent {
    /**
     * The tool use ID.
     *
     * 日本語
     * ツール呼び出し ID。
     */
    private String id;
    /**
     * The tool name.
     *
     * 日本語
     * ツール名。
     */
    private String name;
    /**
     * The tool input.
     *
     * 日本語
     * ツールへの入力。
     */
    private Map<String, Object> input;
    /**
     * List of annotations.
     *
     * 日本語
     * 注釈の一覧。
     */
    private List<Annotation> annotations;

    /**
     * Creates a new ToolUseBlock instance.
     *
     * 日本語
     * ToolUseBlock インスタンスを作成する。
     */
    public ToolUseBlock() {}

    /**
     * Gets the tool use ID.
     *
     *
     * 日本語
     * ツール呼び出し IDを取得する。
     * @return The tool use ID
     *
     * ツール呼び出し ID
     */
    public String getId() {
        return id;
    }

    /**
     * Sets the tool use ID.
     *
     *
     * 日本語
     * ツール呼び出し IDを設定する。
     * @param id The tool use ID
     *
     * ツール呼び出し ID
     */
    public void setId(String id) {
        this.id = id;
    }

    /**
     * Gets the tool name.
     *
     *
     * 日本語
     * ツール名を取得する。
     * @return The tool name
     *
     * ツール名
     */
    public String getName() {
        return name;
    }

    /**
     * Sets the tool name.
     *
     *
     * 日本語
     * ツール名を設定する。
     * @param name The tool name
     *
     * ツール名
     */
    public void setName(String name) {
        this.name = name;
    }

    /**
     * Gets the tool input.
     *
     *
     * 日本語
     * ツールへの入力を取得する。
     * @return The tool input
     *
     * ツールへの入力
     */
    public Map<String, Object> getInput() {
        return input;
    }

    /**
     * Sets the tool input.
     *
     *
     * 日本語
     * ツールへの入力を設定する。
     * @param input The tool input
     *
     * ツールへの入力
     */
    public void setInput(Map<String, Object> input) {
        this.input = input;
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
     * {@inheritDoc}
     *
     * Sets the list of annotations.
     *
     * 日本語
     * 注釈の一覧を設定する。
     */
    @Override
    public void setAnnotations(List<Annotation> annotations) {
        this.annotations = annotations;
    }

    /**
     * {@inheritDoc}
     *
     * Gets the content of the assistant.
     *
     * 日本語
     * アシスタントが返したコンテンツを取得する。
     */
    @Override
    public Map<String, Object> getContentOfAssistant() {
        return Collections.emptyMap();
    }
}
