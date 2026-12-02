package com.alibaba.qwen.code.cli.session.exception;

/**
 * Exception thrown when a session control operation fails.
 *
 *
 * 日本語
 * セッションの制御操作に失敗したときの例外。
 * @author skyfire
 * @version $Id: 0.0.1
 */
public class SessionControlException extends Exception {
    /**
     * Creates a new exception.
     *
     * 日本語
     * 例外を作成する。
     */
    public SessionControlException() {
    }

    /**
     * Creates a new exception with a message.
     *
     *
     * 日本語
     * メッセージを指定して例外を作成する。
     * @param message The exception message
     *
     * 例外のメッセージ
     */
    public SessionControlException(String message) {
        super(message);
    }

    /**
     * Creates a new exception with a message and cause.
     *
     *
     * 日本語
     * メッセージと原因を指定して例外を作成する。
     * @param message The exception message
     *
     * 例外のメッセージ
     * @param cause The exception cause
     *
     * 例外の原因
     */
    public SessionControlException(String message, Throwable cause) {
        super(message, cause);
    }

    /**
     * Creates a new exception with a cause.
     *
     *
     * 日本語
     * 原因を指定して例外を作成する。
     * @param cause The exception cause
     *
     * 例外の原因
     */
    public SessionControlException(Throwable cause) {
        super(cause);
    }

    /**
     * Creates a new exception with all parameters.
     *
     *
     * 日本語
     * すべてのパラメーターを指定して例外を作成する。
     * @param message The exception message
     *
     * 例外のメッセージ
     * @param cause The exception cause
     *
     * 例外の原因
     * @param enableSuppression Whether suppression is enabled
     *
     * 抑制された例外の記録を有効にするかどうか
     * @param writableStackTrace Whether the stack trace is writable
     *
     * スタックトレースを書き込み可能にするかどうか
     */
    public SessionControlException(String message, Throwable cause, boolean enableSuppression, boolean writableStackTrace) {
        super(message, cause, enableSuppression, writableStackTrace);
    }
}
