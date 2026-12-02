package com.alibaba.qwen.code.daemon;

/** A malformed or unsupported daemon protocol response. （形式が不正か、未対応のデーモンプロトコル応答。） */
public final class DaemonProtocolException extends DaemonException {
    DaemonProtocolException(String message) {
        super(message);
    }

    DaemonProtocolException(String message, Throwable cause) {
        super(message, cause);
    }
}
