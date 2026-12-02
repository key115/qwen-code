package com.alibaba.acp.sdk.utils;

import org.apache.commons.lang3.exception.ContextedException;
import org.apache.commons.lang3.exception.ExceptionContext;

/**
 * Exception thrown when an error occurs during agent initialization.
 *
 * This exception is used to indicate problems that occur when attempting to initialize
 * communication with an ACP agent, such as connection errors or protocol mismatches.
 *
 *
 * 日本語
 * エージェントの初期化に失敗したときの例外。
 *
 * 接続エラーやプロトコルの不一致などにより、ACP エージェントとの通信を初期化できなかったことを表す。
 * @author SkyFire
 * @version 0.0.1
 */
public class AgentInitializeException extends ContextedException {
    /**
     * Constructs a new AgentInitializeException with no message or cause.
     *
     * 日本語
     * メッセージと原因を指定せずに AgentInitializeException を作成する。
     */
    public AgentInitializeException() {
    }

    /**
     * Constructs a new AgentInitializeException with the specified message.
     *
     *
     * 日本語
     * 指定のメッセージで AgentInitializeException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     */
    public AgentInitializeException(String message) {
        super(message);
    }

    /**
     * Constructs a new AgentInitializeException with the specified message and cause.
     *
     *
     * 日本語
     * 指定のメッセージと原因で AgentInitializeException を作成する。
     * @param message The error message
     *
     * エラーメッセージ
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public AgentInitializeException(String message, Throwable cause) {
        super(message, cause);
    }

    /**
     * Constructs a new AgentInitializeException with the specified message, cause, and context.
     *
     *
     * 日本語
     * 指定のメッセージ、原因、コンテキストで AgentInitializeException を作成する。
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
    public AgentInitializeException(String message, Throwable cause, ExceptionContext context) {
        super(message, cause, context);
    }

    /**
     * Constructs a new AgentInitializeException with the specified cause.
     *
     *
     * 日本語
     * 指定の原因で AgentInitializeException を作成する。
     * @param cause The underlying cause of the exception
     *
     * この例外の原因
     */
    public AgentInitializeException(Throwable cause) {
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
    public AgentInitializeException addContextValue(String label, Object value) {
        super.addContextValue(label, value);
        return this;
    }
}
