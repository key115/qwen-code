package com.alibaba.acp.sdk.session.exception;

import org.apache.commons.lang3.exception.ContextedException;
import org.apache.commons.lang3.exception.ExceptionContext;

/**
 * Exception thrown when an error occurs during session creation.
 * This exception is used to indicate problems that occur when attempting to create a new session
 * with an ACP agent, such as communication errors or invalid session parameters.
 *
 *
 * 日本語
 * 既存のセッションを読み込めなかったときの例外。
 * ACP エージェントからセッションを読み込む際の通信エラーや、セッションパラメーターの不備などを表す。
 * @author SkyFire
 * @version 0.0.1
 */
public class SessionLoadException extends ContextedException {
    /**
     * Constructs a new SessionLoadException with no message or cause.
     *
     * 日本語
     * メッセージと原因を指定せずに SessionLoadException を作成する。
     */
    public SessionLoadException() {
    }

    /**
     * Constructs a new SessionLoadException with the specified message.
     *
     *
     * 日本語
     * 指定のメッセージで SessionLoadException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     */
    public SessionLoadException(String message) {
        super(message);
    }

    /**
     * Constructs a new SessionLoadException with the specified message and cause.
     *
     *
     * 日本語
     * 指定のメッセージと原因で SessionLoadException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public SessionLoadException(String message, Throwable cause) {
        super(message, cause);
    }

    /**
     * Constructs a new SessionLoadException with the specified message, cause, and context.
     *
     *
     * 日本語
     * 指定のメッセージ、原因、コンテキストで SessionLoadException を作成する。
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
    public SessionLoadException(String message, Throwable cause, ExceptionContext context) {
        super(message, cause, context);
    }

    /**
     * Constructs a new SessionLoadException with the specified cause.
     *
     *
     * 日本語
     * 指定の原因で SessionLoadException を作成する。
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public SessionLoadException(Throwable cause) {
        super(cause);
    }

    @Override
    public SessionLoadException addContextValue(String label, Object value) {
        super.addContextValue(label, value);
        return this;
    }
}
