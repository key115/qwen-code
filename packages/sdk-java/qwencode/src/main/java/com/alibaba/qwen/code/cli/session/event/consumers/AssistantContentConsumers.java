package com.alibaba.qwen.code.cli.session.event.consumers;

import com.alibaba.qwen.code.cli.protocol.data.AssistantUsage;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.TextAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ThinkingAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolResultAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.AssistantContent.ToolUseAssistantContent;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior;
import com.alibaba.qwen.code.cli.protocol.data.behavior.Behavior.Operation;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.CLIControlPermissionRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.utils.Timeout;

/**
 * Interface for handling different types of assistant content during a session.
 *
 *
 * 日本語
 * セッション中にアシスタントの出力を種類ごとに処理するインターフェース。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public interface AssistantContentConsumers {
    /**
     * Handles text content from the assistant.
     *
     *
     * 日本語
     * アシスタントが返したテキストを処理する。
     * @param session The session
     *
     * セッション
     * @param textAssistantContent The text content from the assistant
     *
     * アシスタントが返したテキスト
     */
    void onText(Session session, TextAssistantContent textAssistantContent);

    /**
     * Handles thinking content from the assistant.
     *
     *
     * 日本語
     * アシスタントが返した思考内容を処理する。
     * @param session The session
     *
     * セッション
     * @param thinkingAssistantContent The thinking content from the assistant
     *
     * アシスタントが返した思考内容
     */
    void onThinking(Session session, ThinkingAssistantContent thinkingAssistantContent);

    /**
     * Handles tool use content from the assistant.
     *
     *
     * 日本語
     * アシスタントが返したツール呼び出しを処理する。
     * @param session The session
     *
     * セッション
     * @param toolUseAssistantContent The tool use content from the assistant
     *
     * アシスタントが返したツール呼び出し
     */
    void onToolUse(Session session, ToolUseAssistantContent toolUseAssistantContent);

    /**
     * Handles tool result content from the assistant.
     *
     *
     * 日本語
     * アシスタントが返したツールの実行結果を処理する。
     * @param session The session
     *
     * セッション
     * @param toolResultAssistantContent The tool result content from the assistant
     *
     * アシスタントが返したツールの実行結果
     */
    void onToolResult(Session session, ToolResultAssistantContent toolResultAssistantContent);

    /**
     * Handles other types of assistant content.
     *
     *
     * 日本語
     * その他の種類のアシスタント出力を処理する。
     * @param session The session
     *
     * セッション
     * @param other The other content from the assistant
     *
     * アシスタントからのその他の出力
     */
    void onOtherContent(Session session, AssistantContent<?> other);

    /**
     * Handles permission requests.
     *
     *
     * 日本語
     * 権限の確認要求を処理する。
     * @param session The session
     *
     * セッション
     * @param permissionRequest The permission request
     *
     * 権限の確認要求
     * @return The behavior for the permission request
     *
     * 権限の確認要求に対する判断
     */
    Behavior onPermissionRequest(Session session, CLIControlPermissionRequest permissionRequest);

    /**
     * Handles permission requests.
     *
     *
     * 日本語
     * 権限の確認要求を処理する。
     * @param session The session
     *
     * セッション
     * @param requestPayload The control request payload
     *
     * 制御要求のペイロード
     * @return The response payload for the control request
     *
     * 制御要求への応答のペイロード
     */
    ControlResponsePayload onOtherControlRequest(Session session, ControlRequestPayload requestPayload);

    /**
     * Handles usage information from the assistant.
     *
     *
     * 日本語
     * アシスタントの使用量情報を処理する。
     * @param session The session
     *
     * セッション
     * @param AssistantUsage The usage information from the assistant
     *
     * アシスタントの使用量情報
     */
    void onUsage(Session session, AssistantUsage AssistantUsage);

    /**
     * Sets the default permission operation.
     *
     *
     * 日本語
     * 既定の権限判断を設定する。
     * @param defaultPermissionOperation The default permission operation
     *
     * 既定の権限判断
     * @return This instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、このインスタンスを返す
     */
    AssistantContentSimpleConsumers setDefaultPermissionOperation(Operation defaultPermissionOperation);

    /**
     * Gets timeout for permission request handling.
     *
     *
     * 日本語
     * 権限の確認要求を処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @return The timeout for permission request handling
     *
     * 権限の確認要求を処理する際のタイムアウト
     */
    Timeout onPermissionRequestTimeout(Session session, CLIControlPermissionRequest permissionRequest);

    /**
     * Gets timeout for other control request handling.
     *
     *
     * 日本語
     * その他の制御要求を処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param requestPayload The control request payload
     *
     * 制御要求のペイロード
     * @return The timeout for other control request handling
     *
     * その他の制御要求を処理する際のタイムアウト
     */
    Timeout onOtherControlRequestTimeout(Session session, ControlRequestPayload requestPayload);

    /**
     * Gets timeout for text handling.
     *
     *
     * 日本語
     * テキストを処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param textAssistantContent The text content from the assistant
     *
     * アシスタントが返したテキスト
     * @return The timeout for text handling
     *
     * テキストを処理する際のタイムアウト
     */
    Timeout onTextTimeout(Session session, TextAssistantContent textAssistantContent);

    /**
     * Gets timeout for thinking handling.
     *
     *
     * 日本語
     * 思考内容を処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param thinkingAssistantContent The thinking content from the assistant
     *
     * アシスタントが返した思考内容
     * @return The timeout for thinking handling
     *
     * 思考内容を処理する際のタイムアウト
     */
    Timeout onThinkingTimeout(Session session, ThinkingAssistantContent thinkingAssistantContent);

    /**
     * Gets timeout for tool use handling.
     *
     *
     * 日本語
     * ツール呼び出しを処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param toolUseAssistantContent The tool use content from the assistant
     *
     * アシスタントが返したツール呼び出し
     * @return The timeout for tool use handling
     *
     * ツール呼び出しを処理する際のタイムアウト
     */
    Timeout onToolUseTimeout(Session session, ToolUseAssistantContent toolUseAssistantContent);

    /**
     * Gets timeout for tool result handling.
     *
     *
     * 日本語
     * ツールの実行結果を処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param toolResultAssistantContent The tool result content from the assistant
     *
     * アシスタントが返したツールの実行結果
     * @return The timeout for tool result handling
     *
     * ツールの実行結果を処理する際のタイムアウト
     */
    Timeout onToolResultTimeout(Session session, ToolResultAssistantContent toolResultAssistantContent);

    /**
     * Gets timeout for other content handling.
     *
     *
     * 日本語
     * その他のコンテンツを処理する際のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param other The other content from the assistant
     *
     * アシスタントからのその他の出力
     * @return The timeout for other content handling
     *
     * その他のコンテンツを処理する際のタイムアウト
     */
    Timeout onOtherContentTimeout(Session session, AssistantContent<?> other);
}
