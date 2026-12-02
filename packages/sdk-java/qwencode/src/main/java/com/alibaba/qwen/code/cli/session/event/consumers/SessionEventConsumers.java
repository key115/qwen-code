package com.alibaba.qwen.code.cli.session.event.consumers;

import com.alibaba.qwen.code.cli.protocol.message.SDKResultMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKSystemMessage;
import com.alibaba.qwen.code.cli.protocol.message.SDKUserMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.assistant.SDKPartialAssistantMessage;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlRequest;
import com.alibaba.qwen.code.cli.protocol.message.control.CLIControlResponse;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlRequestPayload;
import com.alibaba.qwen.code.cli.protocol.message.control.payload.ControlResponsePayload;
import com.alibaba.qwen.code.cli.session.Session;
import com.alibaba.qwen.code.cli.utils.Timeout;

/**
 * Interface for handling different types of events during a session.
 *
 *
 * 日本語
 * セッション中の各種イベントを処理するインターフェース。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public interface SessionEventConsumers {
    /**
     * Handles system messages.
     *
     *
     * 日本語
     * システムメッセージを処理する。
     * @param session The session
     *
     * セッション
     * @param systemMessage The system message
     *
     * システムメッセージ
     */
    void onSystemMessage(Session session, SDKSystemMessage systemMessage);

    /**
     * Handles result messages.
     *
     *
     * 日本語
     * 結果メッセージを処理する。
     * @param session The session
     *
     * セッション
     * @param resultMessage The result message
     *
     * 結果メッセージ
     */
    void onResultMessage(Session session, SDKResultMessage resultMessage);

    /**
     * Handles assistant messages.
     *
     *
     * 日本語
     * アシスタントメッセージを処理する。
     * @param session The session
     *
     * セッション
     * @param assistantMessage The assistant message
     *
     * アシスタントメッセージ
     */
    void onAssistantMessage(Session session, SDKAssistantMessage assistantMessage);

    /**
     * Handles partial assistant messages.
     *
     *
     * 日本語
     * ストリーミングで届くアシスタントメッセージの一部を処理する。
     * @param session The session
     *
     * セッション
     * @param partialAssistantMessage The partial assistant message
     *
     * ストリーミングで届くアシスタントメッセージの一部
     */
    void onPartialAssistantMessage(Session session, SDKPartialAssistantMessage partialAssistantMessage);

    /**
     * Handles user messages.
     *
     *
     * 日本語
     * ユーザーメッセージを処理する。
     * @param session The session
     *
     * セッション
     * @param userMessage The user message
     *
     * ユーザーメッセージ
     */
    void onUserMessage(Session session, SDKUserMessage userMessage);

    /**
     * Handles other types of messages.
     *
     *
     * 日本語
     * その他の種類のメッセージを処理する。
     * @param session The session
     *
     * セッション
     * @param message The message
     *
     * メッセージ
     */
    void onOtherMessage(Session session, String message);

    /**
     * Handles control responses.
     *
     *
     * 日本語
     * 制御応答を処理する。
     * @param session The session
     *
     * セッション
     * @param cliControlResponse The control response
     *
     * 制御応答
     */
    void onControlResponse(Session session, CLIControlResponse<?> cliControlResponse);

    /**
     * Handles control requests.
     *
     *
     * 日本語
     * 制御要求を処理する。
     * @param session The session
     *
     * セッション
     * @param cliControlRequest The control request
     *
     * 制御要求
     * @return The control response
     *
     * 制御応答
     */
    CLIControlResponse<? extends ControlResponsePayload> onControlRequest(Session session, CLIControlRequest<? extends ControlRequestPayload> cliControlRequest);

    /**
     * Gets timeout for system message handling.
     *
     *
     * 日本語
     * システムメッセージ処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param systemMessage The system message
     *
     * システムメッセージ
     * @return The timeout for system message handling
     *
     * システムメッセージ処理のタイムアウト
     */
    Timeout onSystemMessageTimeout(Session session, SDKSystemMessage systemMessage);

    /**
     * Gets timeout for result message handling.
     *
     *
     * 日本語
     * 結果メッセージ処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param resultMessage The result message
     *
     * 結果メッセージ
     * @return The timeout for result message handling
     *
     * 結果メッセージ処理のタイムアウト
     */
    Timeout onResultMessageTimeout(Session session, SDKResultMessage resultMessage);

    /**
     * Gets timeout for assistant message handling.
     *
     *
     * 日本語
     * アシスタントメッセージ処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param assistantMessage The assistant message
     *
     * アシスタントメッセージ
     * @return The timeout for assistant message handling
     *
     * アシスタントメッセージ処理のタイムアウト
     */
    Timeout onAssistantMessageTimeout(Session session, SDKAssistantMessage assistantMessage);

    /**
     * Gets timeout for partial assistant message handling.
     *
     *
     * 日本語
     * ストリーミングで届くアシスタントメッセージ断片の処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param partialAssistantMessage The partial assistant message
     *
     * ストリーミングで届くアシスタントメッセージの一部
     * @return The timeout for partial assistant message handling
     *
     * ストリーミングで届くアシスタントメッセージ断片の処理のタイムアウト
     */
    Timeout onPartialAssistantMessageTimeout(Session session, SDKPartialAssistantMessage partialAssistantMessage);

    /**
     * Gets timeout for user message handling.
     *
     *
     * 日本語
     * ユーザーメッセージ処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param userMessage The user message
     *
     * ユーザーメッセージ
     * @return The timeout for user message handling
     *
     * ユーザーメッセージ処理のタイムアウト
     */
    Timeout onUserMessageTimeout(Session session, SDKUserMessage userMessage);

    /**
     * Gets timeout for other message handling.
     *
     *
     * 日本語
     * その他のメッセージ処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param message The message
     *
     * メッセージ
     * @return The timeout for other message handling
     *
     * その他のメッセージ処理のタイムアウト
     */
    Timeout onOtherMessageTimeout(Session session, String message);

    /**
     * Gets timeout for control response handling.
     *
     *
     * 日本語
     * 制御応答の処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param cliControlResponse The control response
     *
     * 制御応答
     * @return The timeout for control response handling
     *
     * 制御応答の処理のタイムアウト
     */
    Timeout onControlResponseTimeout(Session session, CLIControlResponse<?> cliControlResponse);

    /**
     * Gets timeout for control request handling.
     *
     *
     * 日本語
     * 制御要求の処理のタイムアウトを取得する。
     * @param session The session
     *
     * セッション
     * @param cliControlRequest The control request
     *
     * 制御要求
     * @return The timeout for control request handling
     *
     * 制御要求の処理のタイムアウト
     */
    Timeout onControlRequestTimeout(Session session, CLIControlRequest<?> cliControlRequest);
}
