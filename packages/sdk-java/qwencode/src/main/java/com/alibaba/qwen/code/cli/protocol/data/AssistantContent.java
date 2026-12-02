package com.alibaba.qwen.code.cli.protocol.data;

import java.util.Map;

/**
 * Represents content from the assistant in a Qwen Code session.
 *
 *
 * 日本語
 * Qwen Code セッションでアシスタントが返すコンテンツを表す。
 * @param <C> The type of content
 *
 * コンテンツの型
 * @author skyfire
 * @version $Id: 0.0.1
 */
public interface AssistantContent<C> {
    /**
     * Gets the type of the assistant content.
     *
     *
     * 日本語
     * アシスタントが返したコンテンツの種類を取得する。
     * @return The type of the assistant content
     *
     * アシスタントが返したコンテンツの種類
     */
    String getType();

    /**
     * Gets the actual content from the assistant.
     *
     *
     * 日本語
     * アシスタントが返したコンテンツの本体を取得する。
     * @return The content from the assistant
     *
     * アシスタントが返したコンテンツ
     */
    C getContentOfAssistant();

    /**
     * Gets the message ID associated with this content.
     *
     *
     * 日本語
     * このコンテンツに対応するメッセージ IDを取得する。
     * @return The message ID
     *
     * メッセージ ID
     */
    String getMessageId();

    /**
     * Represents text content from the assistant.
     *
     * 日本語
     * アシスタントが返したテキストを表す。
     */
    interface TextAssistantContent extends AssistantContent<String> {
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
        String getText();
    }

    /**
     * Represents thinking content from the assistant.
     *
     * 日本語
     * アシスタントが返した思考内容を表す。
     */
    interface ThinkingAssistantContent extends AssistantContent<String> {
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
        String getThinking();
    }

    /**
     * Represents tool use content from the assistant.
     *
     * 日本語
     * アシスタントが返したツール呼び出しを表す。
     */
    interface ToolUseAssistantContent extends AssistantContent<Map<String, Object>> {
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
        Map<String, Object> getInput();
    }

    /**
     * Represents tool result content from the assistant.
     *
     * 日本語
     * アシスタントが返したツールの実行結果を表す。
     */
    interface ToolResultAssistantContent extends AssistantContent<String> {
        /**
         * Gets whether the tool result indicates an error.
         *
         *
         * 日本語
         * ツールの実行結果がエラーを示すかどうかを取得する。
         * @return Whether the tool result indicates an error
         *
         * ツールの実行結果がエラーを示すかどうか
         */
        Boolean getIsError();

        /**
         * Gets the tool result content.
         *
         *
         * 日本語
         * ツールの実行結果の内容を取得する。
         * @return The tool result content
         *
         * ツールの実行結果の内容
         */
        String getContent();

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
        String getToolUseId();
    }
}
