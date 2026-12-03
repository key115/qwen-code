package com.alibaba.qwen.code.runtimebroker;

// 【補足】このファイルの役割: DB などストアの一時的な障害（接続断・タイムアウトなど）を表す例外。
// 「データが矛盾している」等の恒久的なエラー（IllegalStateException）と型で区別することで、
// 呼び出し側が「再試行すれば直るかもしれない障害」として扱える。

/** A store outage, distinct from a permanent repository invariant violation. （ストアの障害。リポジトリの不変条件違反という恒久的なエラーとは区別される） */
public final class StoreFailureException extends IllegalStateException {
    public StoreFailureException(String message, Throwable cause) {
        super(message, cause);
    }
}
