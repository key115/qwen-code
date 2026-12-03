package com.alibaba.qwen.code.cli.protocol.message.assistant.block;

// 【補足】このファイルの役割: ツール（Tool Calling）の実行結果（type="tool_result"）を表すブロック。
// tool_use_id で、どの ToolUseBlock（モデルが出したツール呼び出し要求）に対する結果かを対応付ける。
// is_error が true の場合、ツール実行が失敗したことを示し、内容はエラーメッセージになる。

import com.alibaba.fastjson2.annotation.JSONField;
import com.alibaba.fastjson2.annotation.JSONType;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;

/**
 * Represents a tool result content block.
 *
 *
 * 日本語
 * ツールの実行結果を格納するコンテンツブロックを表す。
 * @author skyfire
 * @version $Id: 0.0.1
 */
@JSONType(typeKey = "type", typeName = "tool_result")
public class ToolResultBlock extends ContentBlock<String> implements ToolResultAssistantContent {
    /**
     * The tool use ID.
     *
     * 日本語
     * ツール呼び出し ID。
     */
    @JSONField(name = "tool_use_id")
    private String toolUseId;

    /**
     * The result content.
     *
     * 日本語
     * 実行結果の内容。
     */
    @JSONField(name = "content")
    private String content;

    /**
     * Whether the result is an error.
     *
     * 日本語
     * 実行結果がエラーかどうか。
     */
    @JSONField(name = "is_error")
    private Boolean isError;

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
    public String getToolUseId() {
        return toolUseId;
    }

    /**
     * Sets the tool use ID.
     *
     *
     * 日本語
     * ツール呼び出し IDを設定する。
     * @param toolUseId The tool use ID
     *
     * ツール呼び出し ID
     */
    public void setToolUseId(String toolUseId) {
        this.toolUseId = toolUseId;
    }

    /**
     * Gets the result content.
     *
     *
     * 日本語
     * 実行結果の内容を取得する。
     * @return The result content
     *
     * 実行結果の内容
     */
    public String getContent() {
        return content;
    }

    /**
     * Sets the result content.
     *
     *
     * 日本語
     * 実行結果の内容を設定する。
     * @param content The result content
     *
     * 実行結果の内容
     */
    public void setContent(String content) {
        this.content = content;
    }

    /**
     * Gets whether the result is an error.
     *
     *
     * 日本語
     * 実行結果がエラーかどうかを取得する。
     * @return Whether the result is an error
     *
     * 実行結果がエラーかどうか
     */
    public Boolean getIsError() {
        return isError;
    }

    /**
     * Sets whether the result is an error.
     *
     *
     * 日本語
     * 実行結果がエラーかどうかを設定する。
     * @param isError Whether the result is an error
     *
     * 実行結果がエラーかどうか
     */
    public void setIsError(Boolean isError) {
        this.isError = isError;
    }

    /** {@inheritDoc} （親クラス/インターフェースの説明を継承する） */
    @Override
    public String getContentOfAssistant() {
        return content;
    }
}
