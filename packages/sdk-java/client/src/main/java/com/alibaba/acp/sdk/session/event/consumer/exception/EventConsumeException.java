package com.alibaba.acp.sdk.session.event.consumer.exception;

import com.alibaba.acp.sdk.protocol.jsonrpc.Error;

import org.apache.commons.lang3.exception.ContextedRuntimeException;
import org.apache.commons.lang3.exception.ExceptionContext;

/**
 * Exception thrown when an error occurs during event consumption.
 *
 * This exception is used to indicate problems that occur when processing events
 * from an ACP agent, such as invalid request parameters or processing errors.
 * It includes an error object that can be sent back to the agent.
 *
 *
 * 日本語
 * イベントの処理中にエラーが発生したときの例外。
 *
 * ACP エージェントからの要求のパラメーターが無効な場合や、イベントの処理に失敗した場合などに使う。
 * エージェントに返せるエラーオブジェクトを保持する。
 * @author SkyFire
 * @version 0.0.1
 */
public class EventConsumeException extends ContextedRuntimeException {
    /**
     * Constructs a new EventConsumeException with no message or cause.
     *
     * 日本語
     * メッセージと原因を指定せずに EventConsumeException を作成する。
     */
    public EventConsumeException() {
    }

    /**
     * Constructs a new EventConsumeException with the specified message.
     *
     *
     * 日本語
     * 指定のメッセージで EventConsumeException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     */
    public EventConsumeException(String message) {
        super(message);
    }

    /**
     * Constructs a new EventConsumeException with the specified message and cause.
     *
     *
     * 日本語
     * 指定のメッセージと原因で EventConsumeException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public EventConsumeException(String message, Throwable cause) {
        super(message, cause);
    }

    /**
     * Constructs a new EventConsumeException with the specified message, cause, and context.
     *
     *
     * 日本語
     * 指定のメッセージ、原因、コンテキストで EventConsumeException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     * @param context The exception context
     *
     * 例外のコンテキスト
     */
    public EventConsumeException(String message, Throwable cause, ExceptionContext context) {
        super(message, cause, context);
    }

    /**
     * Constructs a new EventConsumeException with the specified cause.
     *
     *
     * 日本語
     * 指定の原因で EventConsumeException を作成する。
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public EventConsumeException(Throwable cause) {
        super(cause);
    }

    private final Error error = new Error();

    /**
     * Sets the error details for this exception.
     *
     *
     * 日本語
     * この例外のエラー詳細を設定する。
     * @param code The error code
     *
     * エラーコード
     * @param message The error message
     *
     * エラーメッセージ
     * @param detail Additional error details
     *
     * エラーの補足情報
     * @return This exception instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、この例外インスタンスを返す
     */
    public EventConsumeException setError(int code, String message, Object detail) {
        error.setCode(code);
        error.setMessage(message);
        error.setData(detail);
        return this;
    }

    /**
     * Gets the error object associated with this exception.
     *
     *
     * 日本語
     * この例外に関連付けられたエラーオブジェクトを取得する。
     * @return The error object that can be sent back to the agent
     *
     * エージェントに返せるエラーオブジェクト
     */
    public Error getError() {
        return error;
    }
}
