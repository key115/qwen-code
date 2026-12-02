package com.alibaba.qwen.code.daemon;

/** A transport failure for an operation whose outcome is otherwise known. （操作の結果自体は判明している場合の通信障害。） */
public class DaemonTransportException extends DaemonException {
    DaemonTransportException(String message) {
        super(message);
    }

    DaemonTransportException(String message, Throwable cause) {
        super(message, cause);
    }
}
