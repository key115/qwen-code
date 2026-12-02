package com.alibaba.acp.sdk.session.exception;

import org.apache.commons.lang3.exception.ContextedException;
import org.apache.commons.lang3.exception.ExceptionContext;

/**
 * Exception thrown when an error occurs during session creation.
 *
 * This exception is used to indicate problems that occur when attempting to create a new session
 * with an ACP agent, such as communication errors or invalid session parameters.
 *
 *
 * 日本語
 * セッションの作成中にエラーが発生したときの例外。
 *
 * ACP エージェントとのセッションの作成時に、通信エラーや不正なセッションパラメーターなどの問題が発生したことを表す。
 * @author SkyFire
 * @version 0.0.1
 */
public class SessionNewException extends ContextedException {
    /**
     * Constructs a new SessionNewException with no message or cause.
     *
     * 日本語
     * メッセージと原因を指定せずに SessionNewException を作成する。
     */
    public SessionNewException() {
    }

    /**
     * Constructs a new SessionNewException with the specified message.
     *
     *
     * 日本語
     * 指定のメッセージで SessionNewException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     */
    public SessionNewException(String message) {
        super(message);
    }

    /**
     * Constructs a new SessionNewException with the specified message and cause.
     *
     *
     * 日本語
     * 指定のメッセージと原因で SessionNewException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public SessionNewException(String message, Throwable cause) {
        super(message, cause);
    }

    /**
     * Constructs a new SessionNewException with the specified message, cause, and context.
     *
     *
     * 日本語
     * 指定のメッセージ、原因、コンテキストで SessionNewException を作成する。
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
    public SessionNewException(String message, Throwable cause, ExceptionContext context) {
        super(message, cause, context);
    }

    /**
     * Constructs a new SessionNewException with the specified cause.
     *
     *
     * 日本語
     * 指定の原因で SessionNewException を作成する。
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public SessionNewException(Throwable cause) {
        super(cause);
    }

    @Override
    /**
     * Adds a context value to the exception for debugging purposes.
     *
     *
     * 日本語
     * デバッグ用のコンテキスト情報を例外に追加する。
     * @param label The label for the context value
     *
     * コンテキスト値に付けるラベル
     * @param value The context value
     *
     * コンテキストの値
     * @return This exception instance for method chaining
     *
     * 続けてメソッドを呼び出せるよう、この例外インスタンスを返す
     */
    public SessionNewException addContextValue(String label, Object value) {
        super.addContextValue(label, value);
        return this;
    }
}
