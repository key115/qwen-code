package com.alibaba.qwen.code.daemon;

/** Session creation may have succeeded, but its response was unavailable. （セッションの作成が成功した可能性があるが、応答は取得できなかった。） */
public final class SessionCreationOutcomeUnknownException extends MutationOutcomeUnknownException {
    SessionCreationOutcomeUnknownException(Throwable cause) {
        super("POST /session", cause);
    }
}
